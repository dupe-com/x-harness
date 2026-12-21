# Copilot & PR Review Instructions — x-harness

`x-harness` is a zero-dependency local cross-harness runtime (ESM `.mjs`) running on **Node >= 22.5** (`node:sqlite`) and **Bun >= 1.1** (`bun:sqlite`), with bundled skills (`skills/`), lifecycle hooks (`hooks/`), a VS Code/Cursor wake adapter (`adapters/vscode-wake/`), the Claude Code `context-coach` mod (`mods/context-coach/`), and the marketing site (`site/`, Next.js 15).

## Code review guidance

Optimize for **signal over volume**. A short review of real problems is far more useful than an exhaustive list of nitpicks. Prefer fewer, higher-confidence comments.

**Comment on:**

- Correctness bugs, logic errors, missing error handling, race conditions, and SQLite WAL / schema migration issues.
- Security and safety bugs: shell/AppleScript injection, symlink or path traversal in `init`/`uninstall`/skills management, permission-ceiling bypasses, hook cross-session leakage, or auto-wake targeting the wrong pane/process.
- Dual-runtime breakage: code that breaks on either Node 22.5+ or Bun 1.1+, or accidentally introduces runtime npm dependencies into the root package.
- Shell / OS fragility: `ps` truncation, non-POSIX assumptions, or user shell aliases breaking skill/hook scripts.
- Broken or contradictory CLI contracts, MCP tool schemas, or `init`/`uninstall` idempotency.

**Do not comment on** (flagging these is noise):

- Formatting, whitespace, import order, or quote style.
- Naming, wording, or phrasing preferences where the existing choice is already clear.
- Adding comments or docstrings to self-explanatory code.
- Hypothetical edge cases that cannot occur under normal usage unless they represent a real bug or security risk.

### Documentation and Markdown files (`docs/**`, `skills/**`, `**/*.md`)

For prose and Markdown, **only** flag:

- Substantive factual errors or claims that contradict the actual code or CLI behavior.
- Broken links or references to files, flags, or commands that do not exist.
- Internal contradictions between two parts of the same document.

**Do not** flag on docs or skills:

- Citation/path formatting, heading/label phrasing, or stylistic nits.
- Anything a reader or agent would understand fine as written.
- Chronological/changelog entries describing past behavior superseded by later entries.

### General

- Don't re-raise a point already resolved in an existing review thread.
- If a finding is speculative or you can't confirm it against the code, either verify it first or don't assert it as a defect.
