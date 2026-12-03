---
name: new-lane
description: Spin up a fresh git worktree and launch a warm AI coding session in any harness (agy, claude, codex, opencode, cursor) in one step, optionally seeding a starter prompt or ticket brief and reminding how to clean up the finished lane. Use when the user types /new-lane or asks to open a follow-up worktree/session in Claude Code, Antigravity, or Codex.
argument-hint: "<worktree-name> [--harness agy|claude|codex] [--prompt '...']"
---

# /new-lane — open a fresh worktree + warm harness session

Eliminates manual boilerplate when spinning up a follow-up lane across harnesses (`agy`, `claude`, `codex`, `opencode`, `cursor`).

## 1. Launch the worktree + harness in one command

Run:

```bash
x-harness launch \
  --worktree <worktree-name> \
  --harness <agy|claude|codex|opencode|cursor> \
  --tmux-session <session-or-dev> \
  --prompt "<ticket / concise brief>"
```

What this does automatically:
- **Worktree**: reuses `<repo>/branches/<name>` (bare worktree repos) or `<repo>-worktrees/<name>` if it already exists, or creates it from `main` (pass `--base <ref>` to override).
- **Identity**: infers the workstream prefix (`<ws>-<task>`), builder role, and deterministic emoji window title.
- **Session**: opens a new tmux window in the target session (omit `--tmux-session` or pass `--no-tmux` to run directly) and starts the chosen harness with the starter prompt seeded.
- **Repo-specific wrapper**: if the repo provides its own worktree bootstrapper (e.g. `bun run new <name>` or `scripts/feature.sh` for `.env` / symlink setup), run that first so repo-specific files are copied, then call `x-harness launch --worktree <name> ...` which will cleanly reuse the created directory.

## 2. Clean wrap-up for the finished lane

Never delete the directory a live session is still standing in. After the new lane is open and the old lane's PR is merged, give the user the exact one-liner to run after closing the old pane:

```bash
git -C <repo-root> worktree remove <old-worktree-path>
```

(Or `bun run rm <old-name>` in repos that ship a worktree removal script.)
