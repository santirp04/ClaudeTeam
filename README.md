# ClaudeTeam

A local web console for running multi-agent Claude teams. Configure agent topologies, stream live output, and watch agents debate — all powered by your existing Claude Code CLI session (no API key needed).

![ClaudeTeam terminal UI](.github/preview.png)

## Modes

| Mode | Description |
|------|-------------|
| **Hierarchical** | One orchestrator delegates tasks to subagents, then synthesizes their results |
| **Peer** | Agents run sequentially, each building on the previous agent's output |
| **Debate** | All agents respond in parallel across multiple phases — first staking positions, then rebutting each other |

## Requirements

- [Node.js](https://nodejs.org) v18+
- [Claude Code CLI](https://claude.ai/code) installed and authenticated (`claude` must be in your PATH)

## Install

```bash
git clone https://github.com/santirp04/ClaudeTeam.git
cd ClaudeTeam
npm install
```

## Run

```bash
npm start
```

Then open **http://localhost:3000** in your browser.

For auto-reload during development:

```bash
npm run dev
```

## Usage

1. **Choose a mode** — Hierarchical, Peer, or Debate — in the left sidebar
2. **Configure agents** — set names, models (`opus`, `sonnet`, or `haiku`), and optional system prompts
3. **For Debate mode** — select the number of phases (2–5); Phase 1 is initial positions, Phase 2+ are rebuttals
4. **Type a prompt** and press `Enter` to run
5. Press `Shift+Enter` for multiline prompts, `Ctrl+L` to clear the terminal

Agent configurations are saved automatically in your browser's localStorage.

## How it works

Each agent runs as a separate `claude -p` subprocess, inheriting your existing OAuth session. The server streams stdout over a WebSocket to the browser terminal in real time.

In **Hierarchical** mode, the orchestrator uses a structured marker format (`<<<DELEGATE:{"agent":"id","task":"..."}>>>`) to signal task delegation — the server intercepts these, spawns the appropriate subagents, then feeds results back for a final synthesis pass.

In **Debate** mode, all agents run via `Promise.all` in each phase, so their streams appear simultaneously in the split-screen layout.
