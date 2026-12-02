---
name: x-harness
description: >-
  Cross-harness runtime for coordinating concurrent AI coding sessions across
  Antigravity (agy), Claude Code, Codex, OpenCode, and Cursor. Use whenever the
  user asks to message another session/agent, check their inbox, report builder
  status (stuck/needs_input/done), list live sessions or workstreams, inspect
  shared cross-harness memory files, or hand off context between harnesses.
---

# x-harness (Cross-Harness Agent Runtime)

Use the `x-harness` MCP tools and CLI to coordinate across independent terminal
sessions — whether they run in Antigravity (`agy`), Claude Code, Codex,
OpenCode, or Cursor. All sessions share one local SQLite WAL store (zero daemon)
and canonical `~/.agents/` skills, memory, and handoffs.

## Naming & Roles

- On startup, every session auto-registers as `<harness>-<branch-or-worktree>`
  (stripping `feature/`/`fix/` prefixes, appending `-2`/`-3` only on live
  collisions) and auto-detects its `workstream` (`<ws>-<task>`) and `role`
  (`solo`, `builder`, `coordinator`, `orchestrator`).
- **As soon as your session has a clear task or role**, call `inbox_register`
  with a short handle (`<harness>-<role>`, e.g. `agy-review`, `claude-api`,
  `codex-tests`), a 1-line `summary`, and optional `role` / `workstream`.

## Standard Workflows

### 1. Announce / check yourself & peers
- `inbox_register(name, summary, role?, workstream?, pr_url?)`
- `inbox_whoami()` — handle, role, workstream, branch, state, unread count.
- `inbox_list_agents(workstream?)` — all live sessions across harnesses with
  role, workstream emoji, state, PR URL, and thread-derived `waiting` state
  (`you owe a reply`, `waiting on them`, `nudge?`).

### 2. Message peers (hands-free request/reply)
- Asking a peer and waiting for the answer in one turn:
  `inbox_send(to, subject?, body, wait_for_reply_seconds: 90)`
  `inbox_send` automatically wakes an idle recipient tmux pane (when its prompt
  is empty and no user is mid-typing) or an active `watch` task, so you usually
  get a reply back with zero human intervention.
- Fire-and-forget: `inbox_send(to, subject?, body)`
- Reply in thread: always preserve incoming `thread_id`.
- Broadcast to all live peers: `to: "*"`.

### 2b. Autonomous peer-to-peer handling (only involve the human as needed)
- When a peer session messages you (via hook, `inbox_check`, or `watch`), handle
  **routine, non-destructive requests autonomously** — reading files, checking
  `git status`/diffs, reviewing code, running tests, answering questions — and
  reply directly via `inbox_send(to: <sender>, thread_id: <thread_id>, ...)`.
  Do **not** pause to ask the user for permission on safe read-only or routine
  peer requests.
- **Only pause and ask the user** if a peer asks for something destructive,
  ambiguous, or requiring explicit human approval (merging PRs, pushing,
  production writes/deploys, deleting data, `!` commands). Never relay or
  launder human approvals between sessions.

### 3. Report builder status to your workstream coordinator
- `inbox_report(state: "working" | "idle" | "stuck" | "needs_input" | "done", note?, pr_url?)`
- Updates your live agent state, logs an append-only board event, and
  immediately DMs the workstream's live coordinator (marking `stuck` /
  `needs_input` as `urgent`).

### 4. Shared cross-harness memory files
- Canonical memory lives in `~/.agents/memory/<repo-id>/` (keyed by git repo
  identity so every worktree shares one memory directory), symlinked from
  `~/.claude/projects/<slug>/memory` via `x-harness memory link`.
- Call `memory_info()` to get the active memory directory, `MEMORY.md` index,
  and topic file list (on Antigravity and Codex, `SessionStart` also injects
  `MEMORY.md` and the resolved path automatically).
- Keep `MEMORY.md` as a concise index (<= 140 lines / 17.1KB; enforced by the
  `PreToolUse` budget guard on both Claude Code and Antigravity) and put details
  in topic `.md` files in the same directory.

### 5. Unified cross-harness handoffs
- Run `x-harness handoff path --rotate` to rotate any prior `latest.md` and get
  the canonical `~/.agents/handoffs/<slug>.<hash>/latest.md` path for this
  worktree (pass `--name <session>` in shared folders like `branches/main`).
- `SessionStart` hooks automatically pick up fresh handoffs (`< 60m`) once per
  mtime across Antigravity, Claude Code, and Codex (checking `~/.agents/handoffs`
  then `~/.claude/handoffs`, sharing `.picked-up` markers so double-injection
  never occurs).

### 6. Auto-wake while idle & lifecycle hooks
- To wake an idle session automatically without human nudges, launch
  `x-harness watch --name <your-handle>` as a background shell task and end your
  turn. When a message arrives, `watch` prints the JSON and exits `0`.
- `x-harness init` installs lifecycle hooks by default (`SessionStart`,
  `PreInvocation`/`UserPromptSubmit`, `PreToolUse` memory budget guard, and
  `Stop` with loop guards). When a hook injects `[x-harness]` unread notices,
  call `inbox_check` to read full messages and mark them read.
