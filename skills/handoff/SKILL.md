---
name: handoff
description: Write a handoff document so the next fresh session in this directory (in any harness) picks the work up automatically once. Use when the user types "/handoff", says they are running out of context or want a fresh session, or asks to wrap up or hand off unfinished work. In the Orchestrator, a user-typed "/handoff all" asks every lane past the yellow context tier to hand off.
argument-hint: "[all | what the next session will be used for]"
---

# /handoff — compact a session into a cross-harness pickup doc

Write a crisp handoff document summarising the current conversation so the next fresh session in this directory picks it up automatically — whether you reopen in Claude Code, Antigravity (`agy`), Codex, OpenCode, or Cursor.

**`/handoff all`** (the argument is exactly `all`) is a different job: the Orchestrator asks every lane that needs it to hand off. Read `all.md` in this skill's folder and follow it instead of the steps below. Do not write a handoff for this session.

## 1. Get the canonical path (never derive it by hand)

Run:

```bash
x-harness handoff path --rotate --cwd "<the folder this session started in>"
```

This archives any existing `latest.md` to a timestamped `archive-*.md`, creates the directory if needed, and prints the exact path to write. Write your handoff document to that exact path.

- **The start folder, never the shell's current one:** the path is keyed by the folder, and without `--cwd` it is the shell's current folder, which moves with any `cd` the session made. The next session starts in the start folder and looks there, so a handoff keyed anywhere else is never picked up.

- **Shared directories** (e.g. a bare worktree root holding `branches/` or `branches/main`): pass `--name <session-name>` so unrelated sessions in the same folder don't collide.
- **Once-only automatic pickup:** `x-harness` wires a `SessionStart` hook across harnesses that reads `latest.md` once and updates `.picked-up` (sharing markers with legacy `pickup.sh`), so nothing ever double-injects.

## 2. Structure to write

Start with a short title and a single concrete one-sentence summary blockquote (this is what the pickup banner shows to the human):

```markdown
# <short title naming the work, not "Handoff">

> <one concrete sentence: where the work stands and what the next session should do first>
```

Then include only the sections that matter for a cold reader:
- **Current state** — branch, latest commit SHA, open PRs, test status, what is already done.
- **Next steps** — ordered, concrete actions to pick up immediately.
- **What would mislead a fresh agent** — non-obvious gotchas, live hooks, sandbox limits, or dead ends already ruled out.
- **What must NOT be done** — explicit user constraints or guardrails.
- **Disposable state** — temporary files, background servers, or scratch branches to clean up.

Keep it concise, grounded in tool output, and self-contained — the next session starts with zero memory of this conversation.
