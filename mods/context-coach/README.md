# context-coach (Claude Code mod)

> **Claude Code only.** Uses Claude Code's plugin mod API (`AbovePrompt` UI band, `ui.toast`, `session.measure`, `turn.step`). Not supported in Antigravity, Codex, OpenCode, or Cursor.

Warns you once when a session crosses your **yellow (200K)** and **red (300K)** context-window tiers — showing a toast, attaching a prompt note so Claude raises it at a natural break, and rendering an above-prompt band with a one-key `h` (`/handoff`) button and `d` (dismiss). Also provides `/context-coach` to inspect what is consuming the context window.

## Shared thresholds with `x-harness statusline`

Both `context-coach` and `x-harness statusline` read the same configuration in priority order:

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

## Install

```bash
claude plugin marketplace add dupe-com/x-harness
claude plugin install context-coach@x-harness --scope user
```

To make the one-key `Hand off` button work, make sure `/handoff` is installed via `x-harness init`.

## Verify

1. Restart Claude Code and run `/context-coach` — it prints the current context usage, zone (`green`/`yellow`/`red`), and top categories.
2. When a session crosses 200K tokens, a yellow toast and above-prompt band appear; pressing `h` runs `/handoff`.

## Remove

```bash
claude plugin uninstall context-coach@x-harness
```
