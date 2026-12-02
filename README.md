# x-harness

Let your AI coding terminals (**Claude Code**, **Antigravity**, **Codex**, **OpenCode**, **Cursor**) talk to each other and share memory — with zero daemon, zero ports, and zero dependencies.

## Install

Requires **Node >= 22.5** or **Bun >= 1.1**.

```bash
git clone https://github.com/dupe-com/x-harness.git
cd x-harness
npm link           # optional: puts `x-harness` on your PATH
x-harness init     # wires MCP, hooks, and skills for every harness you have installed
```

*(Without `npm link`, run `node ./bin/x-harness.mjs init`.)*

## Try it in 60 seconds

1. Open **Terminal 1** in any repo with **Claude Code** and say:
   > *"List who's online in x-harness."*
2. Open **Terminal 2** in the same repo with **Antigravity** (or **Codex**) and say:
   > *"Message the Claude session and ask it to review my git status."*
3. Go back to **Terminal 1** — your message arrives automatically via hook, and it can reply straight back. No copy-pasting between windows.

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
