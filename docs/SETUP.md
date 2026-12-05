# Setup & Reference Guide

One section for every **skill**, **mod**, **hook**, and **CLI command** shipped by `x-harness`: what it does, which harnesses it works in, how to install it, how to verify it, and how to remove it.

For the 60-second quickstart, see [README.md](../README.md).

---

## Shared Settings

### Context-Window Warning Tiers (`200K` yellow / `300K` red)

Both `x-harness statusline` and the Claude Code `context-coach` mod read the same threshold setting in priority order:

1. Env vars: `X_HARNESS_CONTEXT_YELLOW` and `X_HARNESS_CONTEXT_RED`
2. Config file: `~/.config/x-harness/config.json` (respects `XDG_CONFIG_HOME`):
   ```json
   {
     "context": {
       "yellow": 200000,
       "red": 300000
     }
   }
   ```
3. Defaults: `200000` (yellow) and `300000` (red)

### Terminal Agent Status Signal (OSC 7501 — Herdr / Ghostty)

`x-harness` automatically emits the open **OSC 7501 Program Status Protocol** escape sequence (`ESC ] 7501 ; state=<idle|working|blocked|done|error>[:kind=question][:app=<harness>][:title=<b64>][:msg=<b64>] ST`) from `inbox_report` and lifecycle hooks (`SessionStart`, `PreInvocation`/`UserPromptSubmit`, `Stop`) directly to the pane TTY (never to MCP/hook `stdout`), so terminals like [Herdr](https://herdr.dev/) and Ghostty show live per-pane status across every harness.

- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Enabled by default after `x-harness init`.
- **Inside tmux (`allow-passthrough`):** When `TMUX` is set, `x-harness` automatically wraps OSC 7501 in a tmux DCS passthrough envelope (`ESC P tmux; ... ESC \`, doubling inner ESC bytes). To let tmux 3.3+ forward the sequence to your outer terminal, add to `~/.tmux.conf`:
  ```tmux
  set -g allow-passthrough all   # or `on` for active pane only
  ```
  *Limitation:* An outer terminal (like Herdr) owns one PTY per tmux client, not per inner tmux pane. Multi-pane tmux windows share one client status; for 1:1 per-pane status in Herdr, run agents directly in Herdr panes (or separate tmux clients / `tmux -CC` windows).
- **Verify:** Run with a capture file target:
  ```bash
  X_HARNESS_OSC_7501_TTY=/tmp/osc.log node -e 'import("./src/osc7501.mjs").then(m => m.emitOsc7501({ state: "working", app: "claude" }))' && cat -v /tmp/osc.log
  ```
  You should see `^[]7501;state=working:app=claude^[\` (or wrapped in `^[Ptmux;...^[\` inside tmux).
- **Opt out / disable:** Set `X_HARNESS_OSC_7501=0` in your shell, or add to `~/.config/x-harness/config.json`:
  ```json
  {
    "terminal": {
      "osc7501": false
    }
  }
  ```

### Four-Bucket "Who Needs Me" Views

`x-harness status`, `x-harness triage --list`, and `x-harness orch digest` (`orch_digest`) all group sessions and workstreams into four stable buckets in fixed phone-scan order:

1. **Needs you** (`needs_input`, `stuck`, `broken`, `waiting`, or unread messages)
2. **Done** (completed tasks / `done` state)
3. **Working** (actively running / `in_flight`)
4. **Idle** (resting / `queued` with nothing waiting)

---

## Skills

All bundled skills are installed into `~/.agents/skills/<name>` and symlinked into every detected harness by `x-harness init`.

### `x-harness`
- **What it does:** Teaches an agent how to message peer sessions, check its inbox, report builder status, and share repo memory over the local `x-harness` MCP tools.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `ls -la ~/.agents/skills/x-harness/SKILL.md` and ask your agent to call `inbox_whoami`.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/x-harness`).

### `handoff`
- **What it does:** Compacts a long session into a structured handoff document (`latest.md`) that the next fresh session in the same directory picks up automatically once.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** Run `x-harness handoff path --rotate` or type `/handoff` in a session; verify a fresh session in that directory loads it once.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/handoff`).

### `new-lane`
- **What it does:** Spins up a fresh git worktree and launches a warm session in your chosen harness (`agy`, `claude`, `codex`, `opencode`, `cursor`) with a starter prompt and cleanup reminder.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `x-harness launch --worktree test-lane --harness agy --dry-run`
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/new-lane`).

### `coordinator`
- **What it does:** Guides a Coordinator session managing multiple parallel builder worktrees using `coord_status`, `coord_board`, `coord_sessions`, and `x-harness triage`.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `ls -la ~/.agents/skills/coordinator/SKILL.md` and run `x-harness coord status`.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/coordinator`).

### `orchestrator`
- **What it does:** Guides a multi-workstream Orchestrator session using deterministic zero-token `orch_check` gates, transactional rate caps (`orch_record`), and `<=40`-line rollups.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `x-harness orch check --json`
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/orchestrator`).

---

## Mods (Claude Code Plugins)

### `context-coach` *(Claude Code only)*
- **What it does:** Warns once when a session crosses your shared yellow (`200K`) or red (`300K`) context tier via a toast, a note on the next user prompt, and an above-prompt band with a one-key `h` (`/handoff`) button.
- **Harnesses:** **Claude Code only** (uses Claude Code's plugin UI mod API).
- **Install:**
  ```bash
  claude plugin marketplace add dupe-com/x-harness
  claude plugin install context-coach@x-harness --scope user
  ```
  *(Ensure `/handoff` is installed via `x-harness init` so the `Hand off` button works.)*
- **Verify:** Restart Claude Code and run `/context-coach` to view the current context breakdown and active zone (`green` / `yellow` / `red`).
- **Remove:** `claude plugin uninstall context-coach@x-harness`

---

## Lifecycle Hooks

All lifecycle hooks are wired automatically by `x-harness init` (pass `--no-hooks` to skip) and removed cleanly by `x-harness uninstall`.

### `SessionStart` hook
- **What it does:** Injects shared repo `MEMORY.md` (on Antigravity & Codex), loads any fresh once-only handoff document (`.picked-up` mtime guard), and surfaces unread inbox messages at session startup.
- **Harnesses:** Claude Code (`~/.claude/settings.json`), Antigravity (`~/.gemini/config/hooks.json`), Codex (`~/.codex/hooks.json`).
- **Install:** `x-harness init`
- **Verify:** `x-harness status` (shows hook status per harness) or `echo '{"cwd":"'$PWD'"}' | x-harness hook --harness claude --event SessionStart`.
- **Remove:** `x-harness uninstall` (or re-run `x-harness init --no-hooks`).

### `PreInvocation` / `UserPromptSubmit` hook
- **What it does:** Checks for unread messages scoped to this session's process tree right before a turn runs and injects them as context.
- **Harnesses:** Antigravity (`PreInvocation`), Claude Code (`UserPromptSubmit`).
- **Install:** `x-harness init`
- **Verify:** Send a DM to a session via `inbox_send` and submit a prompt; the unread notice appears automatically.
- **Remove:** `x-harness uninstall`

### `PreToolUse` (`MEMORY.md` budget guard)
- **What it does:** Blocks writes that would push a project's `MEMORY.md` over its line/byte budget (200 lines / 25 KB), instructing the agent to move detail into topic files.
- **Harnesses:** Claude Code, Antigravity (`agy`).
- **Install:** `x-harness init`
- **Verify:** `x-harness status` (confirms hook wiring); tested end-to-end in `npm test`.
- **Remove:** `x-harness uninstall`

### `Stop` hook
- **What it does:** Keeps a session awake for one more turn if an unread peer message arrived while it was finishing, with a built-in loop guard and ancestor-PID scoping.
- **Harnesses:** Claude Code, Antigravity (`agy`).
- **Install:** `x-harness init`
- **Verify:** Send a DM while a peer session is mid-turn; the `Stop` hook surfaces the message when the turn finishes.
- **Remove:** `x-harness uninstall`

---

## CLI Commands

All commands ship inside the single zero-dependency `x-harness` CLI (`~/.local/bin/x-harness`, symlinked by `x-harness init`).

### `x-harness init`
- **What it does:** Detects installed harnesses and wires MCP configs, lifecycle hooks, `~/.agents/skills/`, `~/.local/bin/x-harness`, and optional status line.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `git clone https://github.com/dupe-com/x-harness.git && node x-harness/bin/x-harness.mjs init`
- **Verify:** `x-harness status`
- **Remove:** `x-harness uninstall`

### `x-harness status`
- **What it does:** Prints configured harnesses, hook health, shared memory directory status, online sessions, and workstreams.
- **Harnesses:** All (CLI).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness status`
- **Remove:** `x-harness uninstall`

### `x-harness statusline`
- **What it does:** Renders a zero-dependency 2-line terminal status line (context % using shared 200K/300K tiers, 5h/7d rate limits, model, subagents, git branch, PR badge, unread count, pinned notes, and optional `--brief` sitrep rows).
- **Harnesses:** Antigravity (`agy`), Claude Code.
- **Install:** `x-harness statusline install --only agy,claude` (add `--force` to replace an existing custom `statusLine`).
- **Verify:** `echo '{"cwd":"'$PWD'","model":{"display_name":"Claude"},"context_window":{"used_percentage":15,"total_input_tokens":45000}}' | x-harness statusline`
- **Remove:** Remove the `statusLine` entry from `~/.claude/settings.json` or `~/.gemini/antigravity-cli/settings.json`.

### `x-harness sitrep`
- **What it does:** Lists live local (and optional SSH remote) sessions with AI-distilled 1-line briefs (`ASK`, `DONE`, `NOW`, `NEXT`) generated via lean Haiku (`claude -p --model haiku`, ~18× cheaper with `--no-session-persistence --tools "" --strict-mcp-config --setting-sources ""`).
- **Harnesses:** Claude Code sessions (CLI usable from any terminal; optional `X_HARNESS_SITREP_REMOTE=<ssh-host>`).
- **Install:** Included with `x-harness init`; enable statusline rows with `x-harness statusline --brief` or `X_HARNESS_SITREP=1`.
- **Verify:** `x-harness sitrep list`
- **Remove:** Unset `X_HARNESS_SITREP` and optionally `rm -rf ~/.cache/sitrep`.

### `x-harness messages`
- **What it does:** Displays a human-facing delivery and read-receipt feed (`UNREAD` / `NUDGED HH:MM` / `SURFACED HH:MM` / `READ HH:MM`) with live `--follow` streaming.
- **Harnesses:** All (CLI reading `state.db`).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness messages --limit 10` (or `x-harness messages --follow`).
- **Remove:** `x-harness uninstall`

### `x-harness memory`
- **What it does:** Inspects, locates, or symlinks a repository's canonical shared memory directory (`~/.agents/memory/<repo-id>/`).
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness memory status`
- **Remove:** Standard filesystem symlink (`rm` the symlink in `~/.claude/projects/<slug>/memory` if desired; canonical files remain untouched).

### `x-harness handoff`
- **What it does:** Prints or rotates (`--rotate`) the canonical hashed handoff file path (`latest.md`) for the current worktree or named session.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness handoff status`
- **Remove:** `rm -rf ~/.agents/handoffs` (and `x-harness uninstall` to remove pickup hooks).

### `x-harness watch`
- **What it does:** Blocks until a new unread message arrives for `--name <handle>`, prints the message JSON to stdout, and exits `0` to wake background tasks.
- **Harnesses:** All (especially Antigravity and Claude Code background tasks outside tmux).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness watch --name test-agent --timeout 2`
- **Remove:** `x-harness uninstall`

### `x-harness launch`
- **What it does:** Creates or reuses a git worktree (`--worktree <name>`) and launches a warm session in any harness (`--harness agy|claude|codex|opencode|cursor`) in tmux or directly.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness launch --worktree demo-lane --harness agy --dry-run`
- **Remove:** `x-harness uninstall`

### `x-harness coord`
- **What it does:** Reads or updates structured workstream status (`waiting`, `broken`, `in_flight`, `queued`, `done`), append-only board logs, and live workstream sessions.
- **Harnesses:** All (CLI + `coord_*` MCP tools).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness coord status`
- **Remove:** `x-harness uninstall`

### `x-harness triage`
- **What it does:** Opens an interactive TUI (`y`/`n`/`r`/`d`/`s`/`o`) or scriptable CLI to answer pending Coordinator questions and wake the waiting Coordinator immediately.
- **Harnesses:** All (CLI).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness triage --list`
- **Remove:** `x-harness uninstall`

### `x-harness orch`
- **What it does:** Runs the deterministic zero-token Orchestrator gate (`orch check --json`), transactional rate-limit ledger (`orch record`), and `<=40`-line rollup (`orch digest`).
- **Harnesses:** All (CLI + `orch_*` MCP tools).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness orch check --json`
- **Remove:** `x-harness uninstall`

### `x-harness pr-watch`
- **What it does:** Polls tracked GitHub PRs via `gh` (`--once` or `--interval <s>`) and routes new CI failures, review decisions, and merge conflicts to the owning builder/coordinator.
- **Harnesses:** All (CLI; requires authenticated `gh`).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness pr-watch --once --dry-run`
- **Remove:** `x-harness uninstall`

### `x-harness uninstall`
- **What it does:** Removes all `x-harness` MCP registrations, lifecycle hooks, bundled skills (unless `--keep-skill`), and the `~/.local/bin/x-harness` symlink (add `--purge` to delete `state.db`).
- **Harnesses:** All.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness uninstall && x-harness status`
- **Remove:** `rm -rf ~/Work/x-harness` (or wherever you cloned the repo).
