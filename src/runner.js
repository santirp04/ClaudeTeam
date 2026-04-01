const { spawn } = require('child_process');

/**
 * Spawns a claude CLI process for an agent.
 * @param {object} agentConfig - { id, name, model, systemPrompt }
 * @param {string} prompt - The prompt to send
 * @param {function} emit - Callback for WebSocket events
 * @returns {Promise<string>} - Full output text
 */
function spawnAgent(agentConfig, prompt, emit) {
  return new Promise((resolve, reject) => {
    const { id, name, model, systemPrompt } = agentConfig;

    const args = ['-p', prompt, '--output-format', 'text'];

    if (model && model.trim()) {
      args.push('--model', model.trim());
    }

    if (systemPrompt && systemPrompt.trim()) {
      args.push('--system-prompt', systemPrompt.trim());
    }

    emit({ type: 'agent_start', agentId: id, agentName: name });

    const proc = spawn('claude', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: process.env
    });

    let fullOutput = '';
    let buffer = '';

    proc.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      fullOutput += text;
      buffer += text;

      // Emit in small chunks for smooth streaming
      // Flush buffer when we have content
      emit({ type: 'token', agentId: id, text });
    });

    proc.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      // Only surface real errors, not warnings
      if (text.includes('Error') || text.includes('error')) {
        console.error(`[${name}] stderr:`, text);
      }
    });

    proc.on('close', (code) => {
      emit({ type: 'agent_end', agentId: id });
      resolve(fullOutput.trim());
    });

    proc.on('error', (err) => {
      const message = err.code === 'ENOENT'
        ? `'claude' command not found. Make sure Claude Code CLI is installed and in your PATH.`
        : `Failed to start agent: ${err.message}`;
      emit({ type: 'error', agentId: id, message });
      reject(new Error(message));
    });
  });
}

module.exports = { spawnAgent };
