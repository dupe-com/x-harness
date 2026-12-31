# Multi-Agent Workstreams & Reference

Everything below is **opt-in**. You don't need any of it to use `x-harness` for basic cross-harness messaging, shared memory, or handoffs.

See [ARCHITECTURE.md](./ARCHITECTURE.md) for the full design.

## All 19 MCP Tools (Role-Scoped by Default)

Solo and builder sessions see the 13 core tools upfront (keeping `coord_*` and `orch_*` schemas out of everyday context). Registering as `role: "coordinator"` / `"orchestrator"` or calling `xharness_tool_search` unlocks the rest dynamically via `notifications/tools/list_changed` (set `X_HARNESS_ALL_TOOLS=1` to always list all 19). Any tool can also be called via the shell fallback `x-harness call <tool> '<json>'`.

### Messaging, Delegation & Presence (Core)
| Tool | Purpose |
| :--- | :--- |
| `inbox_whoami` | Show handle, harness, role, permission_mode, live_permission_mode, workstream, branch, state, and unread count |
| `inbox_register` | Claim a short handle (e.g. `claude-api`, `agy-review`), summary, role, permission_mode (`plan`/`ask`/`auto`/`full`), workstream, or PR URL |
| `inbox_list_agents` | List live sessions across harnesses with role, permission_mode, live_permission_mode, workstream emoji, state, and who-owes-whom reply status |
| `inbox_send` | Direct message or `"*"` broadcast with `deliver_mode` (`passive`/`wake_idle`/`interrupt`), `idempotency_key`, `request_id`, anti-polling `next` hint, and optional `wait_for_reply_seconds` |
| `inbox_check` | Read unread messages (marks read by default; skips already-resolved stale alerts) |
| `inbox_wait` | Block up to 110s until a new unread message arrives |
| `inbox_report` | Report builder status (`working`, `waiting_for_children`, `idle`, `stuck`, `needs_input`, `done` + PR URL); logs board event, alerts coordinator, and auto-clears stale blocker alerts on recovery |
| `inbox_delegate` | Spawn a fresh headless one-shot task in another harness/model (`agy`, `claude`, `codex`, `opencode`, `cursor`) with optional `isolation: "worktree"`, monotonic permission ceilings, `idempotency_key`, and `async`/`wait` modes |
| `inbox_delegate_status` | Inspect one delegated task (marks result delivered) or list recent delegations with `work_state` (`working` / `waiting_for_children` / `result_available`) |
| `inbox_delegate_cancel` | Stop a running delegated task by `task_id` |
| `memory_info` | Return canonical memory directory, `MEMORY.md` content, and topic files for the current repo |
| `session_search` | Find past Claude Code, Codex and Antigravity sessions by what was said, with date, folder and reopen command (same as `x-harness search --json`) |
| `xharness_tool_search` | Dynamically load optional `coord_*` / `orch_*` tools on demand |

### Workstream Coordination & Orchestration
| Tool | Purpose |
| :--- | :--- |
| `coord_status` | Read or atomically update workstream status (`waiting`, `broken`, `in_flight`, `queued`, `done`), view pending triage answers, and sync optional `status-<ws>.md` mirror |
| `coord_board` | Read or append to the workstream's append-only board log (`note`, `report`, `decision`, `routed`, `answer`, `handback`) |
| `coord_sessions` | List live builder/coordinator sessions in a workstream with state, PR URL, and who-owes-whom status |
| `orch_check` | Zero-token Orchestrator gate across all workstreams (30m push safety net, 60m stuck lane nudge, queued lane start under caps, dead-coordinator restart) |
| `orch_record` | Transactionally record an Orchestrator action BEFORE acting (`<= 10` lanes/ws, `<= 1` restart/day; `denied` halts without retrying) |
| `orch_digest` | Render a concise `<= 40`-line cross-workstream rollup digest |

### Workstream keys: `<project>/<ws>`

Every workstream has a two-part key, such as `dupe-com/frag` or `x-harness/agy`, so two projects can each have a `misc` workstream.

- A session learns its project, workstream and role from worktools' `work where <folder> --json`, once per folder. Without `work` (or when it says the folder is outside every project), x-harness falls back to the folder rules: the first word of a folder under `branches/`, `.worktrees/`, `.claude/worktrees/`, `.agents/worktrees/` or a sibling `<repo>-worktrees/`, with the root folder's name as the project.
- Anywhere you pass a workstream (`coord_status`, `coord_board`, `coord_sessions`, `inbox_register`, `inbox_list_agents`, `--workstream`), a bare name like `frag` still works. It resolves to the one key that ends in `/frag`. If two projects both have `frag`, x-harness asks for the full key. A bare name nobody uses yet takes your own project. A name stored exactly as given (an old bare row) is used as is.
- A coordinator can live outside every project, in `~/Work/_ops/<ws>-coord`, where its key is `_ops/<ws>`. Its builders stay in their projects and keep keys like `dupe-com/<ws>`. While a coordinator session is registered under `_ops/<ws>` and the project key has no coordinator of its own, the project key reports to it: builder reports and coordinator lookups go to `_ops/<ws>`, and `coord_sessions` and `inbox_list_agents` for `_ops/<ws>` include those builders. The bare name `<ws>` then resolves to `_ops/<ws>` instead of being ambiguous. A builder that starts after the move joins `_ops/<ws>` directly, so its board items, PRs and triage rows land where the coordinator reads; builders that were already running keep their project key until they restart, and the lists, reports, PR watch and triage cover them meanwhile. A coordinator started in a project lane with the bare name keeps its folder's key instead of taking over `_ops/<ws>`. Full keys still mean exactly what they say. If a project key still has its own coordinator registered, the bare name stays ambiguous. Old bare keys (from before project keys) are never routed.
- `worktree_root` keeps its old meaning, the folder x-harness runs `git -C` in. `work where` decides the project, workstream and role.
- Emoji and tab titles still use the bare name, so colors do not change.
- Databases from before keys existed keep working: a session whose folder says `dupe-com/frag` joins the old `frag` board. Run the one-off migration to rename the old rows:

```bash
x-harness migrate-keys --dry-run      # prints old -> new keys, changes nothing
x-harness migrate-keys                # renames them in one transaction; safe to re-run
x-harness migrate-keys --db <copy.db> --dry-run   # try it on a copy first
```

The migration takes each workstream's project from its stored repo root. Agent rows follow their workstream, so a builder that joined from another project's folder stays with its coordinator. If a workstream's new key already has its own row, that name is reported as a conflict and left alone. Board items that would collide with an item already on the new key stay behind and are listed. Run it once the sessions that started before the upgrade have restarted: an older session still holding the bare name in memory can write it back.

## CLI Reference (Multi-Agent Workstreams)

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

# Cross-harness launcher (auto-detects current tmux session, or pass --tmux-session / --no-tmux) & PR feedback router
x-harness launch --harness agy --model gemini-4-neon-high --role builder --workstream chat --prompt "Review PR #42"
x-harness launch --harness codex --role builder --workstream chat --tmux-session dev
x-harness pr-watch --once                           # Route new CI/review/conflict events via gh
```

An agy session started by `x-harness launch` in tmux gets Remote Control turned on, so you can follow and steer it from Antigravity's web or mobile app: x-harness types `/remote-control` into its pane once agy shows the starter prompt (`x-harness agy-remote-control --pane <id>` does this step on its own). It does not use agy's `--remote-control` flag, because with it agy 1.5.25 drops the `-i` prompt in about a third of starts. No daemon is needed. Set `X_HARNESS_AGY_REMOTE_CONTROL=0` to launch without it.

## Auto-Wake an Idle Session

`inbox_send` automatically wakes idle recipients without stealing window focus across:
- **tmux** (`tmux send-keys` gated by hook `attention` state + live pane verification + prompt safety checks)
- **iTerm2** (macOS AppleScript by `$ITERM_SESSION_ID` `unique ID`, gated by TTY foreground verification + visible screen checks)
- **Ghostty** (macOS 1.3+ AppleScript by terminal `id`, gated by hook-confirmed `idle`/`done` + TTY foreground verification)
- **macOS Terminal.app** (AppleScript by tab TTY, gated by TTY foreground verification + visible screen checks)
- **VS Code / Cursor integrated terminal** (via the zero-dep `x-harness-wake` extension installed automatically by `x-harness init` into `~/.vscode/extensions` and `~/.cursor/extensions`; reload the editor window once after `init`)

For any other terminal (or without the VS Code extension), run `watch` as a background shell task in Antigravity or Claude Code and end your turn:

```bash
x-harness watch --name agy-review
```

When a message arrives, `watch` prints the JSON to stdout and exits `0`, waking the session automatically.

## Lifecycle Hooks

`x-harness init` wires lightweight hooks by default (pass `--no-hooks` to opt out):

- **Antigravity (`~/.gemini/config/hooks.json`)**: `SessionStart` (memory + handoff + unread + `attention=idle`), `PreInvocation` (unread + `attention=working`), `PreToolUse` (`MEMORY.md` budget guard), `Stop` (unread continuation with loop guard, ancestor-PID scoping, and `attention=idle`)
- **Claude Code (`~/.claude/settings.json`)**: `SessionStart` (handoff + unread + `attention=idle`), `UserPromptSubmit` (unread + `attention=working`), `PreToolUse` (`MEMORY.md` budget guard), `Stop` (unread block with loop guard & ancestor-PID scoping; marks the pane `done`), `Notification` (permission prompt → `blocked` + iTerm alert), `PostToolUse` / `PostToolUseFailure` (`blocked` → `working`), `SessionEnd` (clears the pane state)
- **Codex (`~/.codex/hooks.json`)**: `SessionStart` (memory + handoff + unread + `attention=idle`), `UserPromptSubmit` (unread + `attention=working`), `Stop` (unread block with `stop_hook_active` loop guard + `attention=idle`); hooks also backfill `tmux_target` when Codex's MCP daemon couldn't see `$TMUX`

Reference templates live in [`hooks/agy-hooks.json`](../hooks/agy-hooks.json), [`hooks/claude-hooks.json`](../hooks/claude-hooks.json), and [`hooks/codex-hooks.json`](../hooks/codex-hooks.json).
