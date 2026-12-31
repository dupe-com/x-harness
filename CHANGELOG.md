# Release Notes

All notable changes to `x-harness` are documented in this file.

`x-harness` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) conventions. When you run `x-harness update` (or `x-harness upgrade`), new entries between your installed commit and the latest release are shown automatically.

## [Unreleased]

### Added
- **`context-coach` auto handoff (opt-in):** With `context.autoHandoffPercent` (or `X_HARNESS_CONTEXT_AUTO_HANDOFF`) set, a Claude Code session that reaches that share of its context window writes its `/handoff`, clears itself once idle, and carries on as a fresh session from the handoff.
- **Search every past session (`x-harness search`):** `x-harness search 'why did we cap refunds at $100'` finds old Claude Code, Codex and Antigravity sessions by what you typed and what the agent replied, and prints the date, folder, harness and the command that reopens each one. Filter with `--project`, `--harness`, `--days` and `--limit`; `--json` gives other tools a stable format. Agents get the same search as the `session_search` MCP tool, and `/confused` uses it for topic questions. The index is its own private file, removes keys, tokens and passwords before writing, and updates when you search, so there is no daemon and nothing leaves your machine.
- **Update command & release notes (`x-harness update` / `x-harness upgrade`):** One-command self-update that fetches the latest `x-harness`, shows release notes and local install changes vs your current version, fast-forwards the checkout safely, and re-runs `init` to refresh hooks, skills, MCP configs, and extensions (`--check` / `--dry-run`, `--no-pull`, `--no-init`, `--json`). Also adds `x-harness --version` and version/commit reporting in `x-harness status`.
- **Native auto-wake outside tmux (`src/wake.mjs`):** Automatically wakes idle coding sessions without stealing focus in **iTerm2**, **Ghostty (1.3+)**, **macOS Terminal.app**, and **VS Code / Cursor** integrated terminals (via a bundled zero-dependency wake extension installed by `x-harness init`, opt out with `--no-vscode-ext`) (#24).
- **Hook-driven attention state & iTerm alerts (`src/agent-alerts.mjs`):** Marks Claude Code panes `blocked` at permission/elicitation prompts and `done` when a turn finishes in a background pane, storing state in tmux `@agent_state` and the SQLite `attention` column and emitting OSC 9 iTerm alerts (opt out via `X_HARNESS_ALERTS=0` or `~/.config/x-harness/config.json`) (#21).
- **Four everyday workflow skills:** Bundled `/done` (worktree & PR exit check + safe cleanup), `/confused` (catch-up summary from Claude Code & Codex transcripts), `/post-merge` (PR post-merge checklist with repo-skill handover), and `/update-team` (draft Slack + ticket updates with approval gate) (#20).
- **`/handoff all` & `x-harness handoff candidates` (`src/handoff-all.mjs`):** Lets the Orchestrator inspect live lanes by context size from transcripts and ask every lane past the yellow tier to write its handoff note (#19).
- **Antigravity Remote Control for launched lanes (`src/agy-remote-control.mjs`):** Automatically enables per-session `/remote-control` on tmux-launched `agy` lanes after the initial brief appears (#14).
- **Shared workflow skills & Claude built-in ports:** Bundled `/reviews` and `/rebased` for all harnesses, plus `/code-review`, `/simplify`, `/security-review`, and `/ship` for non-Claude harnesses (`x-harness-skip: claude`) with automatic backups when an existing folder would be replaced (#12).
- **Two-part `<project>/<ws>` workstream keys & `x-harness migrate-keys`:** Namespaces workstreams by project (via `work where` or repo/worktree layout) so multiple projects can share workstream names without colliding, with an opt-in `migrate-keys` migration command (#11).
- **Claude Code permission mode & live mode tracking:** Records Claude Code's initial `permission_mode` and continuously tracks `live_permission_mode` across mode switches (Shift+Tab) so wake and delegation ceilings stay enforced (#9, #10).
- **Antigravity (`agy`) launcher, headless delegation (`inbox_delegate`), and role-scoped MCP tools:** Adds `inbox_delegate` / `inbox_delegate_status` / `inbox_delegate_cancel`, `xharness_tool_search`, `x-harness call` CLI fallback, `--model` / `--effort` / `--mode` flags on `x-harness launch`, monotonic permission ceilings, and the Coordinator model routing table (#7).
- **OSC 7501 terminal agent status signals & 4-bucket views (`src/osc7501.mjs`):** Emits OSC 7501 status escape sequences (with tmux DCS passthrough and opt-out) for Herdr/Ghostty, and groups `status`, `triage`, and `orch digest` into four stable buckets (`Needs you`, `Done`, `Working`, `Idle`) (#4).
- **`context-coach` Claude Code mod & Setup Reference Guide (`docs/SETUP.md`):** Ports the Claude Code `context-coach` plugin (`.claude-plugin/marketplace.json`), shares configurable `200K`/`300K` context warning tiers (`src/context-tiers.mjs`) with `statusline`, and documents every skill, mod, hook, and CLI command (#3).
- **`x-harness.dev` website & `/pilled` questionnaire (`site/`):** Added the Next.js site and developer workflow questionnaire with structured logging and analytics (#1, #2).
- **Built-in cross-harness terminal status line (`x-harness statusline`), `x-harness sitrep`, `x-harness messages`, `--worktree` launch, `/handoff`, and `/new-lane`:** Zero-dependency 2-line terminal status line, lean-Haiku session briefs (`sitrep`), live delivery/read receipt feed (`messages --follow`), hands-free idle tmux auto-wake, and `~/.local/bin/x-harness` CLI shim on `init` (commits `0426a48`..`9aa3270`).

### Changed
- **Hook-driven auto-wake & modern pane detection:** Switched auto-wake to use hook-driven `attention` state (`blocked`/`working`/`done`/`idle`) plus live foreground process verification instead of fragile divider scraping; fixed Codex hook registration (`hooks.json` schema with `SessionStart`, `UserPromptSubmit`, `Stop`) (#22).
- **Builder tmux tab placement:** `x-harness launch` now opens new builders as split panes inside their workstream's coordinator tab (up to `X_HARNESS_TMUX_MAX_PANES`, overflowing into `<ws> builders N`) instead of spawning detached windows (#18).
- **`_ops` coordinator bare workstream resolution:** Coordinators running in `~/Work/_ops/<ws>-coord` now answer to their bare workstream name and receive reports from sibling project builders (#16).
- **Non-destructive shared skills management (`.x-harness-shared`):** `init` and `uninstall` track only files owned by `x-harness` inside `~/.agents/skills/<name>` and back up conflicting folders before overwriting, preserving user-added scripts and custom skills (#13).

### Fixed
- **`--help` never runs a command:** `x-harness launch --help` opened a real session. `--help` or `-h` after any command now only prints help.
- **`/confused` reads logs more accurately:** It now shows messages sent with an image, messages typed while the agent was working, and the arguments of slash commands. It no longer lists compaction summaries as something you typed, or Codex's own helper sessions.
- **iTerm2 auto-wake, detached Codex discovery, and `ps` truncation:** Added plain-text Claude/Codex placeholder prompt detection, trailing blank row trimming, `ps -ww` + `lsof` native terminal discovery for detached-daemon MCP servers (such as Codex), removal of AppleScript `System Events` dependency, and bounded terminal contents reads (#25).
- **`/post-merge` & `/reviews` shell alias resilience:** Replaced `ls` checks with POSIX `[ -f ]` tests so shells aliasing `ls` (e.g. `eza --icons`) still find repo-local post-merge checklists and rebase markers (#23).
- **One-shot `x-harness call` safety:** Prevented one-shot CLI calls from accidentally claiming `coordinator`/`orchestrator` roles from inherited environment variables or folder names, or overwriting live session rows (#17).
- **`/new-lane` worktree creation in `branches/` layouts:** Always runs worktree `git` commands from `branches/main` rather than an outer checkout or symlink (#15).
- **Permission ceiling & interrupt hardening:** Enforced permission ceilings on `wake_idle` and interrupts, scoped builder status reports to their own workstream, waited for idle after Escape interrupts, and validated `idempotency_key`/`request_id` length (#8).
- **`context-coach` dynamic threshold copy:** Formatted warning note and distance text from configured yellow/red thresholds instead of hardcoded `200K`/`300K` strings (#5).

---

## [0.5.0] - 2026-12-01

### Added
- **Cross-harness session launcher (`x-harness launch`):** Launch warm Claude Code, Antigravity, Codex, OpenCode, or Cursor sessions in tmux or directly (`e5f84f5`).
- **GitHub PR feedback router (`x-harness pr-watch`):** Polls tracked PRs via `gh` and routes CI failures, review decisions, and merge conflicts to owning builders/coordinators (`e5f84f5`).
- **Unified `SessionStart` handoff pickup & non-destructive memory symlink migration:** Automatic once-only handoff loading (`.picked-up` markers) across harnesses (`05fc2c7`).

## [0.4.0] - 2026-12-01

### Added
- **Zero-token Orchestrator gate (`x-harness orch`):** Deterministic `orch check`, transactional rate-limit ledger (`orch record`), `<=40`-line rollup digest (`orch digest`), and `orchestrator` skill (`1f32d2f`).

## [0.3.0] - 2026-12-01

### Added
- **Workstream Coordinators & Human Triage TUI (`x-harness coord`, `x-harness triage`):** Structured workstream state (`waiting`, `broken`, `in_flight`, `queued`, `done`), append-only board events, interactive triage inbox, and `coordinator` skill (`38583ac`).

## [0.2.0] - 2026-12-01

### Added
- **Rebranded to `x-harness`:** Added workstreams, builder status reporting (`inbox_report`), shared repo-keyed cross-harness memory (`~/.agents/memory/<repo-id>/`), and `PreToolUse` `MEMORY.md` budget guard (`d408f9c`, `aaa3aae`).

## [0.1.0] - 2026-12-01

### Added
- **Initial `@dupe/agent-inbox` release:** Zero-dependency local SQLite WAL MCP message broker for Antigravity, Claude Code, Codex, OpenCode, and Cursor, lifecycle hooks (`SessionStart`, `PreInvocation`, `UserPromptSubmit`, `Stop`) with ancestor-PID scoping, and canonical `~/.agents/skills` symlink installer (`b7db1c0`..`71de3b6`).
