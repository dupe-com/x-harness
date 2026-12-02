# x-harness

Zero-dependency local cross-harness runtime for AI coding agents — shared **inbox**, **memory files**, **handoffs**, **lifecycle hooks**, **workstream roles/reports**, and **multi-agent coordination** across **Antigravity (`agy`)**, **Claude Code**, **Codex**, **OpenCode**, and **Cursor**.

- **Zero daemon, zero ports, zero npm dependencies** — backed by a single local SQLite database (WAL mode) using Node 22.5+'s built-in `node:sqlite` or Bun's built-in `bun:sqlite`.
- **Cross-harness messaging & presence** — every session auto-registers its harness, git branch, workstream, role, and PID (dead sessions pruned automatically), with one-call `wait_for_reply_seconds` and background `watch` auto-wakeup.
- **Shared cross-harness memory files** — repo-keyed canonical memory in `~/.agents/memory/<repo-id>/` (shared across all git worktrees), zero-data-loss Claude symlink migration (`x-harness memory link`), automatic `SessionStart` index injection for Antigravity & Codex, and a dual Claude/Agy `PreToolUse` `MEMORY.md` budget guard.
- **Canonical `~/.agents/` + relative symlinks** — `x-harness init` installs skills once into `~/.agents/skills/` and symlinks detected harness directories (preserving dotfiles symlinks automatically).

See [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) for the full layered Orchestrator → Coordinator → Builder architecture and roadmap.

## Quickstart

From a local clone (recommended until `@dupe/x-harness` is published to npm):

```bash
git clone https://github.com/dupe-com/x-harness.git
cd x-harness
npm link           # puts `x-harness` on your PATH (optional; or call `node ./bin/x-harness.mjs`)
x-harness init
```

Or once published to npm:

```bash
npx -y @dupe/x-harness init
```

Check configured harnesses, hooks, skill symlinks, memory, and live agents anytime:

```bash
x-harness status
```

## Shared Cross-Harness Memory

```bash
# Inspect active memory dir, repo-id, MEMORY.md size, and topic files
x-harness memory status

# Migrate & symlink ~/.claude/projects/<slug>/memory -> ~/.agents/memory/<repo-id>/
x-harness memory link
```

- Every git worktree of the same repository resolves to the **same `<repo-id>`** (derived from `origin` remote URL or `git-common-dir`).
- On Antigravity and Codex, the `SessionStart` hook injects `MEMORY.md` plus the resolved absolute path of the memory directory so agents can read topic files directly even inside a shell sandbox. Claude Code skips hook injection to avoid double-loading.
- Both Claude Code (`Write|Edit`) and Antigravity (`write_file|edit_file`) enforce the `MEMORY.md` budget guard (`<= 140` lines / `17,510` bytes) before writes land, preventing silent tail truncation.

## MCP Tools (14)

| Tool | Purpose |
| :--- | :--- |
| `inbox_whoami` | Show handle, harness, role, workstream, branch, state, and unread count |
| `inbox_register` | Claim a short handle (e.g. `claude-api`, `agy-review`), summary, role, workstream, or PR URL |
| `inbox_list_agents` | List live sessions across harnesses with role, workstream emoji, state, and who-owes-whom reply status |
| `inbox_send` | Direct message or `"*"` broadcast (optional `wait_for_reply_seconds`) |
| `inbox_check` | Read unread messages (marks read by default) |
| `inbox_wait` | Block up to 110s until a new unread message arrives |
| `inbox_report` | Report builder status (`working`, `idle`, `stuck`, `needs_input`, `done` + PR URL); logs board event & alerts live coordinator |
| `memory_info` | Return canonical memory directory, `MEMORY.md` content, and topic files for the current repo |
| `coord_status` | Read or atomically update workstream status (`waiting`, `broken`, `in_flight`, `queued`, `done`), view pending triage answers, and sync optional `status-<ws>.md` mirror |
| `coord_board` | Read or append to the workstream's append-only board log (`note`, `report`, `decision`, `routed`, `answer`, `handback`) |
| `coord_sessions` | List live builder/coordinator sessions in a workstream with state, PR URL, and who-owes-whom status |
| `orch_check` | Zero-token Orchestrator gate across all workstreams (30m push safety net, 60m stuck lane nudge, queued lane start under caps, dead-coordinator restart) |
| `orch_record` | Transactionally record an Orchestrator action BEFORE acting (`<= 3` lanes/ws, `<= 10` lanes/day, `<= 1` restart/day; `denied` halts without retrying) |
| `orch_digest` | Render a concise `<= 40`-line cross-workstream rollup digest |

## Coordination, Triage, Orchestration & PR Routing CLI

```bash
# Workstream Coordinator status, board log & live sessions
x-harness coord status [workstream] [--json]
x-harness coord board <workstream> [--append "Decision..." --kind decision]
x-harness coord sessions [workstream]

# Human Triage Inbox (interactive TUI or scriptable CLI)
x-harness triage                                    # Interactive TUI (y/n/r/d/s/o)
x-harness triage --list                             # Plain-text summary
x-harness triage answer <ws> <id> yes               # Instant coordinator wakeup

# Zero-token Orchestrator gate & digest
x-harness orch check --json                         # 0 LLM tokens when should_wake=false
x-harness orch digest [--mark-looked]

# Cross-harness launcher (tmux or direct) & PR feedback router
x-harness launch --harness codex --role builder --workstream chat --tmux-session dev
x-harness pr-watch --once                           # Route new CI/review/conflict events via gh
```

## Auto-Wake an Idle Session (Zero Human Nudge)

```bash
x-harness watch --name agy-review
```

Launch `watch` as a background shell task in Antigravity or Claude Code and end your turn. The moment a message arrives, `watch` prints the message JSON to stdout and exits `0`, triggering your harness's native background-task wakeup.

## Lifecycle Hooks

`x-harness init` installs lightweight lifecycle hooks by default (pass `--no-hooks` to opt out):

- **Antigravity (`~/.gemini/config/hooks.json`)**: `SessionStart` (memory + unread), `PreInvocation` (unread), `PreToolUse` (`MEMORY.md` budget guard), and `Stop` (`continuationActive` loop guard + ancestor-PID session scoping)
- **Claude Code (`~/.claude/settings.json`)**: `SessionStart`, `UserPromptSubmit`, `PreToolUse` (`MEMORY.md` budget guard), and `Stop` (`stop_hook_active` loop guard + ancestor-PID session scoping)
- **Codex (`~/.codex/hooks.json`)**: `session_start` (memory + unread)

Reference templates live in [`hooks/agy-hooks.json`](./hooks/agy-hooks.json), [`hooks/claude-hooks.json`](./hooks/claude-hooks.json), and [`hooks/codex-hooks.json`](./hooks/codex-hooks.json).

## Requirements

- **Node.js >= 22.5** (built-in `node:sqlite`) or **Bun >= 1.1** (built-in `bun:sqlite`)

## Development & Tests

```bash
npm test          # Runs multi-process end-to-end tests on Node
npm run test:bun  # Runs the same suite on Bun
```

## License

MIT
