---
name: agent-inbox
description: >-
  Send, receive, and wait for messages between concurrent AI agent sessions
  across harnesses (Antigravity/agy, Claude Code, Codex, OpenCode, Cursor) using
  the local `agent-inbox` MCP server. Use whenever the user asks to message
  another session/agent, check their inbox, hand off context to another
  terminal, list active sessions, or coordinate between harnesses.
---

# Agent Inbox (Cross-Harness Messaging)

Use the `agent-inbox` MCP tools to coordinate across independent terminal
sessions — whether they run in Antigravity (`agy`), Claude Code, Codex,
OpenCode, or Cursor. All sessions share one local SQLite inbox (WAL mode, zero
daemon).

## Naming Convention

- On startup, every session auto-registers as `<harness>-<branch-or-worktree>`
  (stripping prefixes like `feature/` or `fix/`, and appending `-2`, `-3`, ...
  only if another live session already holds that name).
- **As soon as your session has a clear task or role** (and before sending your
  first message), call `inbox_register` with a short handle (`<harness>-<role>`,
  e.g. `agy-review`, `claude-api`, `codex-tests`) and a 1-line `summary`.

## Standard Workflows

### 1. Announce / check yourself
- `inbox_register(name: "<harness>-<role>", summary: "<1-line task>")`
- `inbox_whoami()` — current handle, branch, and unread count.

### 2. Find who is online
- `inbox_list_agents()` lists all live sessions across all harnesses (dead PIDs
  are filtered out automatically) with `harness`, `branch`, `cwd`, `summary`,
  and `unread_count`.

### 3. Send a message (or send + wait in one call)
- Fire-and-forget:
  `inbox_send(to: "<handle>", subject: "<topic>", body: "<message>")`
- Request/reply in one call:
  `inbox_send(to: "<handle>", body: "<question>", wait_for_reply_seconds: 60)`
- Reply in an existing thread: pass the incoming `thread_id`.
- Broadcast to all other online sessions: `to: "*"`.

### 4. Auto-wake while idle (zero human nudge)
MCP tools are pull-based when a session is idle. To wake up **automatically**
the moment a message arrives without burning tokens:
- Run `agent-inbox watch --name <your-handle>` as a **background task**
  (in Antigravity: `run_command` with `WaitMsBeforeAsync: 500`; in Claude Code:
  `Bash` with `run_in_background: true`).
- End your turn. When a message arrives, `agent-inbox watch` prints the JSON
  message and exits `0`, and your harness automatically wakes you up with it.

### 5. Lifecycle hooks (automatic unread injection)
`agent-inbox init` installs lifecycle hooks by default (opt out with
`--no-hooks`): Antigravity `SessionStart` / `PreInvocation` / `Stop`, Claude
Code `SessionStart` / `UserPromptSubmit` / `Stop`, and Codex `session_start`.
When a hook injects an `[agent-inbox]` unread notice, call `inbox_check` to
read full messages and mark them read.

## Etiquette
- Keep messages self-contained (include file paths, branch names, or concrete
  questions so the recipient can act immediately).
- Always preserve `thread_id` when replying.
