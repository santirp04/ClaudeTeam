const { spawnAgent } = require('./runner');

// ─── Hierarchical helpers ─────────────────────────────────────────────────────

function buildOrchestratorSystemPrompt(subagents, userSystemPrompt) {
  const agentList = subagents
    .map(a => `  - ${a.id} (${a.name}): ${a.systemPrompt || 'General purpose assistant'}`)
    .join('\n');

  const base = `You are an orchestrator agent managing a specialized team. Your job is to analyze the user's request, break it into parts, and delegate each part to the right subagent.

Available subagents:
${agentList}

DELEGATION FORMAT: When you want to delegate a task to a subagent, output this exact marker on its own line:
<<<DELEGATE:{"agent":"agent_id","task":"detailed task description for the agent"}>>>

You may delegate to multiple agents. Output all your delegation markers, then briefly explain your coordination plan. Do NOT attempt to complete delegated tasks yourself — the subagents will handle them.

After delegations are completed, you will be called again to synthesize all results into a final answer.`;

  return userSystemPrompt ? `${userSystemPrompt}\n\n${base}` : base;
}

function parseDelegations(output) {
  const delegations = [];
  const regex = /<<<DELEGATE:([\s\S]*?)>>>/g;
  let match;
  while ((match = regex.exec(output)) !== null) {
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed.agent && parsed.task) {
        delegations.push(parsed);
      }
    } catch {
      // Malformed JSON in delegation marker, skip
    }
  }
  return delegations;
}

// ─── Hierarchical mode ────────────────────────────────────────────────────────

async function runHierarchical(config, prompt, emit, stopSignal) {
  const orchestrator = config.agents.find(a => a.role === 'orchestrator');
  const subagents = config.agents.filter(a => a.role === 'subagent');

  if (!orchestrator) {
    emit({ type: 'error', agentId: 'system', message: 'No orchestrator agent configured. Add an agent with role "orchestrator".' });
    return;
  }

  emit({ type: 'system', message: `Starting hierarchical team: 1 orchestrator + ${subagents.length} subagent(s)` });
  emit({ type: 'phase', phase: 'orchestrating', label: 'Phase 1: Orchestration' });

  const orchestratorConfig = {
    ...orchestrator,
    systemPrompt: buildOrchestratorSystemPrompt(subagents, orchestrator.systemPrompt),
  };

  let orchestratorOutput = '';
  try {
    orchestratorOutput = await spawnAgent(orchestratorConfig, prompt, (event) => {
      emit(event);
    });
  } catch (err) {
    emit({ type: 'error', agentId: orchestrator.id, message: err.message });
    return;
  }

  if (stopSignal.stopped) return;

  const delegations = parseDelegations(orchestratorOutput);

  if (delegations.length === 0) {
    emit({ type: 'system', message: 'Orchestrator handled task directly (no delegations).' });
    emit({ type: 'run_complete' });
    return;
  }

  emit({ type: 'phase', phase: 'delegating', label: `Phase 2: Executing ${delegations.length} delegated task(s)` });

  const results = [];
  for (const delegation of delegations) {
    if (stopSignal.stopped) return;

    const agentConfig = subagents.find(a => a.id === delegation.agent);
    if (!agentConfig) {
      emit({ type: 'system', message: `Warning: Subagent "${delegation.agent}" not found, skipping.` });
      continue;
    }

    emit({
      type: 'delegation',
      fromId: orchestrator.id,
      fromName: orchestrator.name,
      toId: agentConfig.id,
      toName: agentConfig.name,
      task: delegation.task,
    });

    let subOutput = '';
    try {
      subOutput = await spawnAgent(agentConfig, delegation.task, emit);
    } catch (err) {
      emit({ type: 'error', agentId: agentConfig.id, message: err.message });
      subOutput = `[Error: ${err.message}]`;
    }

    results.push({ agentId: agentConfig.id, agentName: agentConfig.name, task: delegation.task, result: subOutput });
  }

  if (stopSignal.stopped) return;

  emit({ type: 'phase', phase: 'synthesizing', label: 'Phase 3: Synthesis' });

  const synthesisPrompt = `The user's original request was: "${prompt}"

Your team has completed their delegated tasks. Here are the results:

${results.map(r => `=== ${r.agentName} (${r.agentId}) ===\nTask: ${r.task}\n\nResult:\n${r.result}`).join('\n\n---\n\n')}

Please synthesize these results into a comprehensive, well-structured final answer for the user. Do not include any delegation markers in your response.`;

  try {
    await spawnAgent(
      {
        ...orchestrator,
        systemPrompt: orchestrator.systemPrompt || 'You are a helpful assistant. Synthesize the work of your team into a clear, comprehensive final answer.',
      },
      synthesisPrompt,
      emit
    );
  } catch (err) {
    emit({ type: 'error', agentId: orchestrator.id, message: err.message });
  }

  emit({ type: 'run_complete' });
}

// ─── Peer mode ────────────────────────────────────────────────────────────────

async function runPeer(config, prompt, emit, stopSignal) {
  const agents = config.agents.filter(a => a.role === 'peer');

  if (agents.length === 0) {
    emit({ type: 'error', agentId: 'system', message: 'No peer agents configured. Add agents with role "peer".' });
    return;
  }

  emit({ type: 'system', message: `Starting peer team: ${agents.length} agent(s) in sequence` });

  const results = [];

  for (let i = 0; i < agents.length; i++) {
    if (stopSignal.stopped) return;

    const agent = agents[i];

    let agentPrompt;
    if (results.length === 0) {
      agentPrompt = prompt;
    } else {
      agentPrompt = `Original request: "${prompt}"\n\nPrevious agents in your team have contributed:\n\n${results.map(r => `--- ${r.agentName} ---\n${r.result}`).join('\n\n')}\n\nNow add your perspective, analysis, or contribution. You may build on, challenge, or extend what has been said.`;
    }

    emit({ type: 'phase', phase: 'peer', label: `Agent ${i + 1} of ${agents.length}: ${agent.name}` });

    let agentOutput = '';
    try {
      agentOutput = await spawnAgent(agent, agentPrompt, emit);
    } catch (err) {
      emit({ type: 'error', agentId: agent.id, message: err.message });
      agentOutput = `[Error: ${err.message}]`;
    }

    results.push({ agentName: agent.name, agentId: agent.id, result: agentOutput });
  }

  emit({ type: 'run_complete' });
}

// ─── Debate mode ──────────────────────────────────────────────────────────────

/**
 * Runs a parallel debate:
 * - Phase 1: All agents respond to the prompt simultaneously (Promise.all)
 * - Phase 2+: All agents respond in parallel, each seeing every other agent's
 *             previous output — they argue, rebut, or refine their positions
 */
async function runDebate(config, prompt, emit, stopSignal) {
  const agents = config.agents.filter(a => a.role === 'debate');
  const totalPhases = Math.max(1, Math.min(10, config.debatePhases || 2));

  if (agents.length === 0) {
    emit({ type: 'error', agentId: 'system', message: 'No debate agents configured. Add agents with role "debate".' });
    return;
  }

  emit({
    type: 'system',
    message: `Starting debate: ${agents.length} agents × ${totalPhases} phase${totalPhases > 1 ? 's' : ''}`,
  });

  // Tell the frontend which agents are debating and how many phases (for layout)
  emit({
    type: 'debate_init',
    agents: agents.map(a => ({ id: a.id, name: a.name })),
    totalPhases,
  });

  let previousRound = []; // [{ agentId, agentName, output }]

  for (let phase = 1; phase <= totalPhases; phase++) {
    if (stopSignal.stopped) return;

    // Signal start of this phase
    emit({ type: 'debate_phase_start', phase, totalPhases });

    // Build per-agent prompts
    const phasePrompts = agents.map(agent => {
      if (phase === 1) {
        // First phase: raw prompt, no prior context
        return { agent, agentPrompt: prompt };
      }

      // Subsequent phases: each agent sees all OTHER agents' previous responses
      const myPrev = previousRound.find(r => r.agentId === agent.id);
      const others = previousRound.filter(r => r.agentId !== agent.id);

      const othersText = others
        .map(r => `━━━ ${r.agentName} argued ━━━\n${r.output}`)
        .join('\n\n');

      const agentPrompt = `Topic: "${prompt}"

${myPrev ? `Your previous position:\n${myPrev.output}\n\n` : ''}The other participants have argued:

${othersText}

Now respond directly to their arguments. Be concise and sharp — defend your position, challenge their reasoning, acknowledge valid points, or refine your stance. Debate round ${phase - 1} of ${totalPhases - 1}.`;

      return { agent, agentPrompt };
    });

    // Run all agents in PARALLEL
    const roundResults = await Promise.all(
      phasePrompts.map(({ agent, agentPrompt }) =>
        spawnAgent(agent, agentPrompt, emit)
          .then(output => ({ agentId: agent.id, agentName: agent.name, output }))
          .catch(err => {
            emit({ type: 'error', agentId: agent.id, message: err.message });
            return { agentId: agent.id, agentName: agent.name, output: `[Error: ${err.message}]` };
          })
      )
    );

    previousRound = roundResults;

    emit({ type: 'debate_phase_end', phase, totalPhases });

    if (stopSignal.stopped) return;
  }

  emit({ type: 'run_complete' });
}

// ─── Entry point ──────────────────────────────────────────────────────────────

function runTeam(config, prompt, emit) {
  const stopSignal = { stopped: false };

  const run = async () => {
    try {
      emit({ type: 'run_start' });
      if (config.mode === 'hierarchical') {
        await runHierarchical(config, prompt, emit, stopSignal);
      } else if (config.mode === 'debate') {
        await runDebate(config, prompt, emit, stopSignal);
      } else {
        await runPeer(config, prompt, emit, stopSignal);
      }
    } catch (err) {
      if (!stopSignal.stopped) {
        emit({ type: 'error', agentId: 'system', message: err.message });
        emit({ type: 'run_complete' });
      }
    }
  };

  run();

  return {
    stop() {
      stopSignal.stopped = true;
    },
  };
}

module.exports = { runTeam };
