---
name: new-lane
description: Spin up a fresh git worktree and launch a warm AI coding session in any harness (agy, claude, codex, opencode, cursor) in one step, optionally seeding a starter prompt or ticket brief and reminding how to clean up the finished lane. Use when the user types /new-lane or asks to open a follow-up worktree/session in Claude Code, Antigravity, or Codex.
argument-hint: "<worktree-name> [--harness agy|claude|codex] [--model <id>] [--effort <level>] [--mode <mode>] [--prompt '...']"
---

# /new-lane — open a fresh worktree + warm harness session

Eliminates manual boilerplate when spinning up a follow-up lane across harnesses (`agy`, `claude`, `codex`, `opencode`, `cursor`).

## 1. Launch the worktree + harness in one command

Run:

```bash
x-harness launch \
  --worktree <worktree-name> \
  --harness <agy|claude|codex|opencode|cursor> \
  --model <optional-model-id> \
  --effort <optional-effort> \
  --mode <optional-mode> \
  --prompt "<ticket / concise brief>"
```

Examples:

```bash
# Spawn an Antigravity (agy) session on Gemini 4 Neon (or Carbon / Helium) in the current tmux session
x-harness launch --harness agy --model gemini-4-neon-high --worktree chat-review --role builder --mode plan --prompt "Audit PR #42 and report findings to claude-chat-coord"

# Spawn a Codex builder on GPT-6.3 Astra
x-harness launch --harness codex --model gpt-6.3-astra --effort high --worktree chat-migrate --role builder --mode auto --prompt "Migrate retailer schema per approved spec"

# Spawn a Claude Code builder on Sonnet 5.6 or Opus 5.6
x-harness launch --harness claude --model sonnet --effort medium --worktree chat-auth --role builder --prompt "Implement OAuth callback flow per spec"
```

What this does automatically:
- **Worktree**: reuses `<repo>/branches/<name>` (bare worktree repos) or `<repo>-worktrees/<name>` if it already exists, or creates it from `main` (pass `--base <ref>` to override).
- **Identity**: infers the workstream prefix (`<ws>-<task>`), builder role, and deterministic emoji window title.
- **Session**: opens in `--tmux-session` (or auto-detects your active `$TMUX` session; pass `--no-tmux` to run directly in foreground). A builder opens as a pane in its workstream's coordinator tab, at most 3 sessions a tab (`X_HARNESS_TMUX_MAX_PANES`; a leftover shell pane leaves room for one more), then in `<ws> builders N` tabs right after it; anything else, a workstream with no coordinator tab, or one whose name another project also uses, gets a tmux window of its own. It starts the chosen harness with the starter prompt seeded (`-i` interactive prompt for `agy`).
- **Repo-specific wrapper**: if the repo provides its own worktree bootstrapper (e.g. `bun run new <name>` or `scripts/feature.sh` for `.env` / symlink setup), run that first so repo-specific files are copied, then call `x-harness launch --worktree <name> ...` which will cleanly reuse the created directory.

## 2. Clean wrap-up for the finished lane

Never delete the directory a live session is still standing in. After the new lane is open and the old lane's PR is merged, give the user the exact one-liner to run after closing the old pane:

```bash
git -C <repo-root> worktree remove <old-worktree-path>
```

(Or `bun run rm <old-name>` in repos that ship a worktree removal script.)
