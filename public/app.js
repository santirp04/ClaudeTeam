/* ─── ClaudeTeam app.js ─────────────────────────────────────────────────────── */
'use strict';

// ─── Constants ────────────────────────────────────────────────────────────────

const WS_URL = 'ws://localhost:3000';
const RECONNECT_INTERVAL = 3000;
const STORAGE_KEY = 'claudeteam_config';

const AGENT_COLORS = [
  'var(--agent-0)',
  'var(--agent-1)',
  'var(--agent-2)',
  'var(--agent-3)',
  'var(--agent-4)',
  'var(--agent-5)',
];

// Resolved hex values for CSS variables (used for inline styles)
const AGENT_COLOR_VALUES = [
  '#f5a623',
  '#58a6ff',
  '#3fb950',
  '#ff7b72',
  '#d2a8ff',
  '#79c0ff',
];

// ─── State ────────────────────────────────────────────────────────────────────

let ws = null;
let wsReconnectTimer = null;
let isRunning = false;
let agentColorMap = {};   // agentId -> color index
let colorIndex = 0;
let sidebarCollapsed = false;
let currentAgentId = null;         // currently streaming agent
let currentTokenSpan = null;       // <span> being appended to
let currentCursor = null;          // blinking cursor element
let debateMode = false;             // true when mode === 'debate'
let debatePanelMap = {};            // agentId -> { body, tokenSpan, cursor, header }
let currentDebateSection = null;    // current .debate-section element

let teamConfig = {
  mode: 'hierarchical',
  debatePhases: 2,       // number of debate phases
  agents: [
    {
      id: 'orchestrator',
      name: 'Orchestrator',
      role: 'orchestrator',
      model: 'claude-sonnet-4-6',
      systemPrompt: '',
    },
    {
      id: 'researcher',
      name: 'Researcher',
      role: 'subagent',
      model: 'claude-sonnet-4-6',
      systemPrompt: 'You are a meticulous research specialist. Provide detailed, accurate information with clear sources and analysis.',
    },
    {
      id: 'writer',
      name: 'Writer',
      role: 'subagent',
      model: 'claude-sonnet-4-6',
      systemPrompt: 'You are a skilled writer. Transform information into clear, engaging, well-structured prose.',
    },
  ],
};

// ─── DOM References ───────────────────────────────────────────────────────────

const $ = (id) => document.getElementById(id);

const dom = {
  sidebar:         () => $('sidebar'),
  sidebarToggle:   () => $('sidebar-toggle'),
  modeSelector:    () => $('mode-selector'),
  agentList:       () => $('agent-list'),
  agentCount:      () => $('agent-count'),
  addAgentBtn:     () => $('add-agent-btn'),
  terminal:        () => $('terminal'),
  terminalWrapper: () => $('terminal-wrapper'),
  debateOptions:   () => $('debate-options'),
  phaseSelector:   () => $('phase-selector'),
  statusDot:       () => $('status-dot'),
  statusText:      () => $('status-text'),
  modelInfo:       () => $('model-info'),
  promptInput:     () => $('prompt-input'),
  runBtn:          () => $('run-btn'),
  runBtnLabel:     () => $('run-btn-label'),
};

// ─── Config Persistence ───────────────────────────────────────────────────────

function saveConfig() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(teamConfig));
  } catch (_) {}
}

function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.agents)) {
        teamConfig = parsed;
        // Normalize agent roles to match the saved mode (guards against stale localStorage)
        teamConfig.agents.forEach((agent, idx) => {
          if (teamConfig.mode === 'hierarchical') {
            agent.role = idx === 0 ? 'orchestrator' : 'subagent';
          } else if (teamConfig.mode === 'debate') {
            agent.role = 'debate';
          } else {
            agent.role = 'peer';
          }
        });
      }
    }
  } catch (_) {}
}

// ─── Agent Color Helpers ──────────────────────────────────────────────────────

function getAgentColorIndex(agentId) {
  if (agentColorMap[agentId] === undefined) {
    agentColorMap[agentId] = colorIndex % AGENT_COLORS.length;
    colorIndex++;
  }
  return agentColorMap[agentId];
}

function getAgentColor(agentId) {
  return AGENT_COLOR_VALUES[getAgentColorIndex(agentId)];
}

function getAgentColorByIndex(idx) {
  return AGENT_COLOR_VALUES[idx % AGENT_COLOR_VALUES.length];
}

// Pre-assign colors to the initial agent config so sidebar colors match terminal
function syncAgentColors() {
  agentColorMap = {};
  colorIndex = 0;
  teamConfig.agents.forEach((agent) => {
    agentColorMap[agent.id] = colorIndex % AGENT_COLORS.length;
    colorIndex++;
  });
}

// ─── WebSocket ────────────────────────────────────────────────────────────────

function connectWS() {
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return;
  }

  setStatus('connecting');

  try {
    ws = new WebSocket(WS_URL);
  } catch (e) {
    scheduleReconnect();
    return;
  }

  ws.onopen = () => {
    clearTimeout(wsReconnectTimer);
    setStatus('connected');
  };

  ws.onclose = () => {
    setStatus('disconnected');
    if (isRunning) {
      setRunning(false);
    }
    scheduleReconnect();
  };

  ws.onerror = () => {
    // onclose will fire after onerror
  };

  ws.onmessage = (evt) => {
    let msg;
    try {
      msg = JSON.parse(evt.data);
    } catch (_) {
      return;
    }
    handleMessage(msg);
  };
}

function scheduleReconnect() {
  clearTimeout(wsReconnectTimer);
  wsReconnectTimer = setTimeout(() => {
    connectWS();
  }, RECONNECT_INTERVAL);
}

function sendMessage(obj) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

// ─── Status Bar ───────────────────────────────────────────────────────────────

function setStatus(state) {
  const dot  = dom.statusDot();
  const text = dom.statusText();
  dot.className = 'dot ' + state;
  const labels = {
    connected:    'Connected',
    connecting:   'Connecting...',
    disconnected: 'Disconnected',
    running:      'Running',
  };
  text.textContent = labels[state] || state;
}

// ─── Server Message Handling ──────────────────────────────────────────────────

function handleMessage(msg) {
  switch (msg.type) {

    case 'system':
      appendSystemLine(msg.message || '');
      break;

    case 'run_start':
      clearTerminal();
      debateMode = (teamConfig.mode === 'debate');
      debatePanelMap = {};
      currentDebateSection = null;
      if (!debateMode) {
        appendSystemLine('Starting run...');
      }
      setStatus('running');
      break;

    case 'agent_start':
      startAgentBlock(msg.agentId, msg.agentName || msg.agentId);
      break;

    case 'token':
      appendToken(msg.agentId, msg.text || '');
      break;

    case 'agent_end':
      endAgentBlock(msg.agentId);
      break;

    case 'delegation':
      appendDelegationLine(
        msg.fromId, msg.fromName || msg.fromId,
        msg.toId,   msg.toName   || msg.toId,
        msg.task    || ''
      );
      break;

    case 'phase':
      appendPhaseLine(msg.phase, msg.label || msg.phase);
      break;

    case 'error':
      appendErrorLine(msg.agentId, msg.message || 'Unknown error');
      break;

    case 'debate_init':
      setupDebateLayout(msg.agents, msg.totalPhases);
      break;

    case 'debate_phase_start':
      startDebatePhase(msg.phase, msg.totalPhases);
      break;

    case 'debate_phase_end':
      endDebatePhase(msg.phase);
      break;

    case 'run_complete':
      endRun();
      break;

    default:
      break;
  }
}

// ─── Terminal Rendering ───────────────────────────────────────────────────────

function clearTerminal() {
  currentAgentId = null;
  currentTokenSpan = null;
  currentCursor = null;
  dom.terminal().innerHTML = '';
}

function scrollToBottom() {
  const wrapper = dom.terminalWrapper();
  wrapper.scrollTop = wrapper.scrollHeight;
}

function appendSystemLine(text) {
  removeCursor();
  const div = document.createElement('div');
  div.className = 'line system-line';
  div.textContent = '# ' + text;
  dom.terminal().appendChild(div);
  scrollToBottom();
}

function appendErrorLine(agentId, message) {
  removeCursor();
  const div = document.createElement('div');
  div.className = 'line error-line';
  const prefix = agentId ? `[${agentId}] ` : '';
  div.textContent = prefix + message;
  dom.terminal().appendChild(div);
  scrollToBottom();
}

function appendPhaseLine(phase, label) {
  removeCursor();

  // Spacer
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  dom.terminal().appendChild(spacer);

  const div = document.createElement('div');
  div.className = 'line phase-line';
  const bar = '─'.repeat(Math.max(2, 36 - label.length));
  div.textContent = `── ${label} ${bar}`;
  dom.terminal().appendChild(div);
  scrollToBottom();
}

function appendDelegationLine(fromId, fromName, toId, toName, task) {
  removeCursor();

  const fromColor = getAgentColor(fromId);
  const toColor   = getAgentColor(toId);

  const div = document.createElement('div');
  div.className = 'line delegation-line';

  const arrow = document.createElement('span');
  arrow.style.color = '#555';
  arrow.textContent = '  ↳ ';

  const fromSpan = document.createElement('span');
  fromSpan.style.color = fromColor;
  fromSpan.style.fontWeight = '600';
  fromSpan.textContent = `[${fromName}]`;

  const sep = document.createElement('span');
  sep.style.color = '#444';
  sep.textContent = ' → ';

  const toSpan = document.createElement('span');
  toSpan.style.color = toColor;
  toSpan.style.fontWeight = '600';
  toSpan.textContent = `[${toName}]`;

  div.appendChild(arrow);
  div.appendChild(fromSpan);
  div.appendChild(sep);
  div.appendChild(toSpan);

  if (task) {
    const taskSpan = document.createElement('span');
    taskSpan.style.color = 'var(--text-dim)';
    const truncated = task.length > 80 ? task.slice(0, 77) + '...' : task;
    taskSpan.textContent = ': ' + truncated;
    div.appendChild(taskSpan);
  }

  dom.terminal().appendChild(div);
  scrollToBottom();
}

function startAgentBlock(agentId, agentName) {
  // In debate mode, panels are managed by startDebatePhase
  if (debateMode) {
    const state = debatePanelMap[agentId];
    if (state) {
      state.header.classList.add('streaming');
    }
    return;
  }

  // End any active block first
  if (currentAgentId && currentAgentId !== agentId) {
    endAgentBlock(currentAgentId);
  }

  removeCursor();

  const color = getAgentColor(agentId);

  // Spacer
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  dom.terminal().appendChild(spacer);

  // Outer block container
  const block = document.createElement('div');
  block.className = 'agent-block';
  block.dataset.agentId = agentId;

  // Header row: [agentName] ─────────
  const header = document.createElement('div');
  header.className = 'agent-block-header';
  header.style.color = color;

  const label = document.createElement('span');
  label.className = 'agent-label';
  label.textContent = `[${agentName}]`;
  label.style.color = color;

  const divider = document.createElement('span');
  divider.className = 'agent-divider';
  divider.style.color = color;

  header.appendChild(label);
  header.appendChild(divider);
  block.appendChild(header);

  // Token stream span
  const tokenSpan = document.createElement('span');
  tokenSpan.className = 'token-stream';
  block.appendChild(tokenSpan);

  dom.terminal().appendChild(block);

  currentAgentId  = agentId;
  currentTokenSpan = tokenSpan;

  // Add blinking cursor
  addCursor(tokenSpan);

  scrollToBottom();
}

function appendToken(agentId, text) {
  if (!text) return;

  if (debateMode) {
    appendTokenDebate(agentId, text);
    return;
  }

  // Normal mode (existing logic)
  if (currentAgentId !== agentId || !currentTokenSpan) {
    startAgentBlock(agentId, agentId);
  }
  removeCursor();
  currentTokenSpan.appendChild(document.createTextNode(text));
  addCursor(currentTokenSpan);
  scrollToBottom();
}

function endAgentBlock(agentId) {
  if (debateMode) {
    const state = debatePanelMap[agentId];
    if (state) {
      state.header.classList.remove('streaming');
      if (state.cursor && state.cursor.parentNode) {
        state.cursor.parentNode.removeChild(state.cursor);
        state.cursor = null;
      }
    }
    return;
  }

  if (currentAgentId === agentId) {
    removeCursor();
    // Append a final newline so next block has breathing room
    if (currentTokenSpan) {
      currentTokenSpan.appendChild(document.createTextNode(''));
    }
    currentAgentId   = null;
    currentTokenSpan = null;
  }
}

// ─── Debate Mode Rendering ────────────────────────────────────────────────────

function setupDebateLayout(agents, totalPhases) {
  // Add debate-active class to terminal for layout override
  dom.terminal().classList.add('debate-active');
}

function startDebatePhase(phase, totalPhases) {
  const terminal = dom.terminal();

  // Phase banner
  const section = document.createElement('div');
  section.className = 'debate-section';

  const banner = document.createElement('div');
  banner.className = 'debate-banner';

  const phaseLabel = phase === 1
    ? `Phase 1 of ${totalPhases}: Initial Positions`
    : `Phase ${phase} of ${totalPhases}: Debate Round ${phase - 1}`;

  const MASCOTS = ['≋', '◆', '∿', '◇', '≈'];
  const mascot = MASCOTS[(phase - 1) % MASCOTS.length];

  banner.innerHTML = `<span class="debate-banner-icon">${mascot}</span><span class="debate-banner-label">${phaseLabel}</span><span class="debate-banner-count">${teamConfig.agents.filter(a => a.role === 'debate').length} agents · parallel</span>`;
  section.appendChild(banner);

  // Panels row
  const row = document.createElement('div');
  row.className = 'debate-panels-row';
  const debateAgents = teamConfig.agents.filter(a => a.role === 'debate');
  row.style.gridTemplateColumns = `repeat(${debateAgents.length}, 1fr)`;
  section.appendChild(row);

  // Create one panel per debate agent
  debateAgents.forEach((agent, idx) => {
    const color = getAgentColorByIndex(idx);

    const panel = document.createElement('div');
    panel.className = 'debate-panel';
    panel.dataset.agentId = agent.id;

    const header = document.createElement('div');
    header.className = 'debate-panel-header';

    const mascotSpan = document.createElement('span');
    mascotSpan.className = 'debate-panel-mascot';
    mascotSpan.style.color = color;
    mascotSpan.textContent = '≋';

    const nameSpan = document.createElement('span');
    nameSpan.className = 'debate-panel-name';
    nameSpan.style.color = color;
    nameSpan.textContent = agent.name;

    header.appendChild(mascotSpan);
    header.appendChild(nameSpan);
    panel.appendChild(header);

    const body = document.createElement('div');
    body.className = 'debate-panel-body';
    panel.appendChild(body);

    row.appendChild(panel);

    // Register panel in map for this phase
    debatePanelMap[agent.id] = { body, tokenSpan: null, cursor: null, header };
  });

  terminal.appendChild(section);
  currentDebateSection = section;
  scrollToBottom();
}

function endDebatePhase(phase) {
  if (currentDebateSection) {
    const endLine = document.createElement('div');
    endLine.className = 'debate-phase-end-line';
    endLine.textContent = `≋  Phase ${phase} complete`;
    currentDebateSection.appendChild(endLine);
  }
  scrollToBottom();
}

function appendTokenDebate(agentId, text) {
  const state = debatePanelMap[agentId];
  if (!state) return;

  // Create token span lazily
  if (!state.tokenSpan) {
    state.tokenSpan = document.createElement('span');
    state.tokenSpan.className = 'token-stream';
    state.body.appendChild(state.tokenSpan);
  }

  // Remove cursor, append text, re-add cursor
  if (state.cursor && state.cursor.parentNode) {
    state.cursor.parentNode.removeChild(state.cursor);
  }

  state.tokenSpan.appendChild(document.createTextNode(text));

  const cursor = document.createElement('span');
  cursor.className = 'cursor';
  state.tokenSpan.appendChild(cursor);
  state.cursor = cursor;

  // Scroll this panel's body to bottom
  state.body.scrollTop = state.body.scrollHeight;
}

function endRun() {
  // Clean up debate cursors
  if (debateMode) {
    Object.values(debatePanelMap).forEach(state => {
      if (state.cursor && state.cursor.parentNode) {
        state.cursor.parentNode.removeChild(state.cursor);
        state.cursor = null;
      }
      if (state.header) {
        state.header.classList.remove('streaming');
      }
    });
    debatePanelMap = {};
  }

  if (currentAgentId) {
    endAgentBlock(currentAgentId);
  }
  removeCursor();
  setRunning(false);
  setStatus('connected');

  // Final system line
  const spacer = document.createElement('div');
  spacer.className = 'spacer';
  dom.terminal().appendChild(spacer);

  appendSystemLine('Run complete.');
}

// ─── Cursor Helpers ───────────────────────────────────────────────────────────

function addCursor(parentSpan) {
  removeCursor();
  const c = document.createElement('span');
  c.className = 'cursor';
  parentSpan.appendChild(c);
  currentCursor = c;
}

function removeCursor() {
  if (currentCursor && currentCursor.parentNode) {
    currentCursor.parentNode.removeChild(currentCursor);
  }
  currentCursor = null;
}

// ─── Run / Stop ───────────────────────────────────────────────────────────────

function setRunning(state) {
  isRunning = state;
  const btn   = dom.runBtn();
  const label = dom.runBtnLabel();

  if (state) {
    btn.classList.add('running');
    label.innerHTML = '<span class="stop-icon"></span>';
    btn.title = 'Stop';
    dom.promptInput().disabled = true;
  } else {
    btn.classList.remove('running');
    label.textContent = 'Run';
    btn.title = 'Run (Enter)';
    dom.promptInput().disabled = false;
    dom.promptInput().focus();
  }
}

function submitRun() {
  const input = dom.promptInput();
  const prompt = input.value.trim();

  if (!prompt) return;

  if (!ws || ws.readyState !== WebSocket.OPEN) {
    appendSystemLine('Not connected. Trying to reconnect...');
    connectWS();
    return;
  }

  const payload = {
    type: 'run',
    config: JSON.parse(JSON.stringify(teamConfig)),
    prompt,
  };

  const sent = sendMessage(payload);
  if (sent) {
    setRunning(true);
    input.value = '';
    autoResizeTextarea(input);
  }
}

function submitStop() {
  sendMessage({ type: 'stop' });
  setRunning(false);
  setStatus('connected');
  appendSystemLine('Stop requested.');
}

// ─── Sidebar ──────────────────────────────────────────────────────────────────

function toggleSidebar() {
  sidebarCollapsed = !sidebarCollapsed;
  const sidebar = dom.sidebar();
  if (sidebarCollapsed) {
    sidebar.classList.add('collapsed');
  } else {
    sidebar.classList.remove('collapsed');
  }
}

// ─── Mode Selector ────────────────────────────────────────────────────────────

function initModeSelector() {
  const selector = dom.modeSelector();
  selector.querySelectorAll('.mode-btn').forEach((btn) => {
    // Sync initial active state
    if (btn.dataset.mode === teamConfig.mode) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }

    btn.addEventListener('click', () => {
      const newMode = btn.dataset.mode;
      if (teamConfig.mode === newMode) return;

      teamConfig.mode = newMode;

      // Update all buttons
      selector.querySelectorAll('.mode-btn').forEach((b) => {
        b.classList.toggle('active', b.dataset.mode === newMode);
      });

      // Re-assign roles based on mode
      teamConfig.agents.forEach((agent, idx) => {
        if (newMode === 'hierarchical') {
          agent.role = idx === 0 ? 'orchestrator' : 'subagent';
        } else if (newMode === 'debate') {
          agent.role = 'debate';
        } else {
          agent.role = 'peer';
        }
      });

      saveConfig();
      renderAgentList();

      const debateOpts = dom.debateOptions();
      if (debateOpts) {
        debateOpts.classList.toggle('hidden', newMode !== 'debate');
      }
    });
  });

  // Sync debate options visibility on startup
  const debateOpts = dom.debateOptions();
  if (debateOpts) {
    debateOpts.classList.toggle('hidden', teamConfig.mode !== 'debate');
  }
}

// ─── Agent Card Rendering ─────────────────────────────────────────────────────

function renderAgentList() {
  const list = dom.agentList();
  list.innerHTML = '';

  syncAgentColors();

  teamConfig.agents.forEach((agent, idx) => {
    const card = buildAgentCard(agent, idx);
    list.appendChild(card);
  });

  dom.agentCount().textContent = teamConfig.agents.length;
}

function buildAgentCard(agent, idx) {
  const template = document.getElementById('agent-card-template');
  const clone = template.content.cloneNode(true);
  const card = clone.querySelector('.agent-card');

  card.dataset.agentId = agent.id;

  // Color bar
  const colorBar = card.querySelector('.agent-color-bar');
  const colorVal = getAgentColorByIndex(idx);
  colorBar.style.background = colorVal;

  // Name input
  const nameInput = card.querySelector('.agent-name-input');
  nameInput.value = agent.name;
  nameInput.addEventListener('input', () => {
    agent.name = nameInput.value;
    saveConfig();
  });

  // Role badge
  const roleBadge = card.querySelector('.role-badge');
  roleBadge.textContent = agent.role;
  roleBadge.className = 'role-badge ' + agent.role;

  // Model select
  const modelSelect = card.querySelector('.model-select');
  modelSelect.value = agent.model;
  modelSelect.addEventListener('change', () => {
    agent.model = modelSelect.value;
    saveConfig();
  });

  // System prompt toggle
  const promptToggle  = card.querySelector('.prompt-toggle');
  const promptWrapper = card.querySelector('.system-prompt-wrapper');
  const promptIcon    = card.querySelector('.prompt-toggle-icon');

  promptToggle.addEventListener('click', () => {
    const isOpen = !promptWrapper.classList.contains('collapsed');
    promptWrapper.classList.toggle('collapsed', isOpen);
    promptToggle.classList.toggle('open', !isOpen);
  });

  promptToggle.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      promptToggle.click();
    }
  });

  // Open if there's an existing system prompt
  if (agent.systemPrompt) {
    promptWrapper.classList.remove('collapsed');
    promptToggle.classList.add('open');
  }

  // System prompt textarea
  const promptInput = card.querySelector('.system-prompt-input');
  promptInput.value = agent.systemPrompt || '';
  promptInput.addEventListener('input', () => {
    agent.systemPrompt = promptInput.value;
    saveConfig();
  });

  // Delete button
  const deleteBtn = card.querySelector('.agent-delete-btn');
  deleteBtn.addEventListener('click', () => {
    teamConfig.agents = teamConfig.agents.filter((a) => a.id !== agent.id);
    saveConfig();
    renderAgentList();
  });

  return card;
}

// ─── Add Agent ────────────────────────────────────────────────────────────────

function addAgent() {
  const id   = 'agent_' + Date.now();
  const idx  = teamConfig.agents.length;
  const role = teamConfig.mode === 'hierarchical'
    ? (idx === 0 ? 'orchestrator' : 'subagent')
    : teamConfig.mode === 'debate'
    ? 'debate'
    : 'peer';

  const agent = {
    id,
    name:         'Agent ' + (idx + 1),
    role,
    model:        'claude-sonnet-4-6',
    systemPrompt: '',
  };

  teamConfig.agents.push(agent);
  saveConfig();
  renderAgentList();

  // Focus the new card's name input
  const newCard = dom.agentList().querySelector(`[data-agent-id="${id}"]`);
  if (newCard) {
    const nameInput = newCard.querySelector('.agent-name-input');
    if (nameInput) {
      nameInput.focus();
      nameInput.select();
    }
  }
}

// ─── Input Handling ───────────────────────────────────────────────────────────

function autoResizeTextarea(el) {
  el.style.height = 'auto';
  const maxH = 180;
  const newH = Math.min(el.scrollHeight, maxH);
  el.style.height = newH + 'px';
}

function initInputBar() {
  const input  = dom.promptInput();
  const runBtn = dom.runBtn();

  input.addEventListener('input', () => {
    autoResizeTextarea(input);
  });

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if (isRunning) return;
      submitRun();
    }
  });

  // Ctrl+L to clear terminal
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'l') {
      e.preventDefault();
      clearTerminal();
    }
  });

  runBtn.addEventListener('click', () => {
    if (isRunning) {
      submitStop();
    } else {
      submitRun();
    }
  });
}

// ─── Phase Selector ───────────────────────────────────────────────────────────

function initPhaseSelector() {
  const selector = dom.phaseSelector();
  if (!selector) return;

  // Sync initial state
  selector.querySelectorAll('.phase-btn').forEach(btn => {
    const phases = parseInt(btn.dataset.phases, 10);
    btn.classList.toggle('active', phases === (teamConfig.debatePhases || 2));
  });

  selector.addEventListener('click', (e) => {
    const btn = e.target.closest('.phase-btn');
    if (!btn) return;
    const phases = parseInt(btn.dataset.phases, 10);
    teamConfig.debatePhases = phases;
    selector.querySelectorAll('.phase-btn').forEach(b => {
      b.classList.toggle('active', parseInt(b.dataset.phases, 10) === phases);
    });
    saveConfig();
  });
}

// ─── Initialisation ───────────────────────────────────────────────────────────

function init() {
  loadConfig();
  syncAgentColors();

  // Sidebar toggle
  dom.sidebarToggle().addEventListener('click', toggleSidebar);

  // Mode selector
  initModeSelector();

  // Phase selector for debate mode
  initPhaseSelector();

  // Agent list
  renderAgentList();

  // Add agent button
  dom.addAgentBtn().addEventListener('click', addAgent);

  // Input bar
  initInputBar();

  // Focus prompt input
  dom.promptInput().focus();

  // WebSocket
  connectWS();
}

document.addEventListener('DOMContentLoaded', init);
