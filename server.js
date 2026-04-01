const express = require('express');
const { WebSocketServer } = require('ws');
const http = require('http');
const path = require('path');
const { runTeam } = require('./src/orchestrator');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  let currentRun = null;

  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }

    if (msg.type === 'run') {
      if (currentRun) {
        currentRun.stop();
      }
      currentRun = runTeam(msg.config, msg.prompt, (event) => {
        if (ws.readyState === 1) { // OPEN
          ws.send(JSON.stringify(event));
        }
      });
    } else if (msg.type === 'stop') {
      if (currentRun) {
        currentRun.stop();
        currentRun = null;
        ws.send(JSON.stringify({ type: 'system', message: 'Run stopped by user.' }));
        ws.send(JSON.stringify({ type: 'run_complete' }));
      }
    }
  });

  ws.on('close', () => {
    if (currentRun) {
      currentRun.stop();
      currentRun = null;
    }
  });

  ws.send(JSON.stringify({ type: 'system', message: 'ClaudeTeam server connected. Configure your team and enter a prompt.' }));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`\x1b[32m✓ ClaudeTeam running at http://localhost:${PORT}\x1b[0m`);
});
