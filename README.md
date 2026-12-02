# x-harness

Let your AI coding terminals (**Claude Code**, **Antigravity**, **Codex**, **OpenCode**, **Cursor**) talk to each other and share memory — with zero daemon, zero ports, and zero dependencies.

## Install

Requires **Node >= 22.5** or **Bun >= 1.1**.

### Option 1: Paste into Claude Code / Antigravity / Codex

```text
Set up x-harness on this machine from https://github.com/dupe-com/x-harness: verify Node >= 22.5 (or Bun >= 1.1), clone the repo to ~/Work/x-harness (or ~/.local/share/x-harness-src), run `node bin/x-harness.mjs init`, verify with `x-harness status`, and tell me what was configured and to restart my session.
```

### Option 2: Manual commands

```bash
git clone https://github.com/dupe-com/x-harness.git
node x-harness/bin/x-harness.mjs init
```

`init` wires MCP, hooks, and skills for every harness you have installed, and symlinks `x-harness` into `~/.local/bin` when present (otherwise run `npm link` inside `x-harness`).

## Try it in 60 seconds

1. Open **Terminal 1** in any repo with **Claude Code** (in tmux, or running `x-harness watch`).
2. Open **Terminal 2** in the same repo with **Antigravity** (or **Codex**) and say:
   > *"Message the Claude session, ask it to review my git status, and wait for its reply."*
3. Watch Claude wake up automatically, check `git status`, and reply straight back into Terminal 2 — zero copy-pasting, zero manual nudging. You're only interrupted if a peer asks for something destructive or needing approval.

## What works out of the box

- **Cross-harness messaging** — Every open session auto-registers with its harness, branch, and PID. Agents can DM, broadcast (`*`), wait for a reply in one call, or auto-wake while idle (`x-harness watch`).
- **Shared project memory** — Memory lives in `~/.agents/memory/<repo-id>/` (shared across git worktrees). Opening Antigravity or Codex in a repo automatically loads your `MEMORY.md` at session start, and a `PreToolUse` hook keeps `MEMORY.md` under its line/byte limit on both Claude Code and Antigravity. Run `x-harness memory link` to symlink an existing Claude memory folder non-destructively.
- **Cross-harness handoffs** — Run `x-harness handoff path --rotate` to write a handoff note; the next fresh session in that directory (in any harness) picks it up once automatically.

Check what's configured and who's online anytime:

```bash
x-harness status
```

## Scaling up (optional)

When you're running multiple parallel worktrees and want a Coordinator, Human Triage TUI (`x-harness triage`), zero-token Orchestrator gate (`x-harness orch check`), tmux launcher (`x-harness launch`), or GitHub PR feedback router (`x-harness pr-watch`), see:

- [Multi-Agent Workstreams & Tool Reference](./docs/MULTI-AGENT.md)
- [Architecture](./docs/ARCHITECTURE.md)

## Development & Tests

```bash
npm test          # End-to-end test suite on Node
npm run test:bun  # Same suite on Bun
```

## License

MIT
