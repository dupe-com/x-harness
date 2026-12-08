---
name: simplify
description: Clean up the current change for reuse, simplicity and efficiency, then apply the fixes. Quality only; it does not hunt for bugs (that is /code-review). Use for /simplify.
metadata:
  x-harness-skip: claude
---

# Simplify

Make the change smaller and plainer without changing what it does. This pass looks for code that
repeats what already exists, does more than it needs to, or does it the slow way, and then fixes
it. It does not look for bugs; that is `/code-review`.

Claude Code has its own built-in `/simplify`; x-harness installs this skill only for the other
harnesses (agy, Codex, OpenCode, Cursor).

## Step 1: find the change

```bash
base=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD || echo origin/main)
git diff "$(git merge-base HEAD "$base")"     # committed + uncommitted
git status --porcelain                        # untracked new files count too
```

If the user named files, limit the pass to those. If there is no change, say so and stop.

## Step 2: look for cleanups, in this order

1. **Reuse.** New code that re-implements a helper, util, component or type the repo already has.
   Search for it (`rg`, `git grep`) before you claim it exists, and point at it by `file:line`.
2. **Simplify.** Dead code, unused parameters or imports, needless abstraction (a wrapper,
   interface or config option with one user), deep nesting that an early return removes,
   duplicated branches, hand-rolled code where the standard library has it.
3. **Efficiency.** Work inside a loop that could happen once, N+1 queries or requests, sequential
   awaits that are independent, repeated parsing or sorting, large copies where a view would do.
   Only where it matters at the sizes this code really sees.
4. **Altitude.** Code at the wrong level: business logic in a UI component, a one-off special case
   inside a shared helper, a comment explaining *what* where a better name would do.

Stay inside the change. Don't refactor code the change didn't touch, unless the change copied it
(then reuse it instead).

## Step 3: apply

Make each cleanup as its own small edit. Keep behaviour the same: same inputs, same outputs, same
errors. When a cleanup would change behaviour, don't make it; list it as a question instead.

Then run the repo's typecheck and the tests closest to the change (commands from the repo's
`AGENTS.md` / `CLAUDE.md` or `package.json` scripts). If something fails because of a cleanup,
undo that cleanup.

## Step 4: report

```markdown
**Simplified <what>: <K> cleanups applied, <net lines> lines.** Checks: <command → result>.

- `path/file.ts:40` — reused `formatPrice` from `lib/money.ts:12` instead of a new copy
- `path/other.ts:88` — removed unused `opts` parameter (no callers pass it)

Left alone (would change behaviour):
- `path/x.ts:10` — <what and why it needs a decision>
```

## Hard rules

- No behaviour changes. No bug fixes slipped in either; report a bug you spot as a note.
- Never commit or push from this skill. The user reviews the edits first.
- Don't touch generated files, lock files or vendored code.
