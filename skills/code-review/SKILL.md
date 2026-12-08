---
name: code-review
description: Review the current diff, or a PR number/URL/branch, for real bugs. Reports findings ranked by severity, each with file:line evidence. Use for /code-review or "review my changes".
metadata:
  x-harness-skip: claude
---

# Code review

Find the bugs in a change before someone else does. The output is a short, ranked list of real
problems, each one tied to a `file:line` and backed by evidence from the code. A finding you
can't back up doesn't go in the list.

Claude Code has its own built-in `/code-review`; x-harness installs this skill only for the other
harnesses (agy, Codex, OpenCode, Cursor), so the same command works everywhere.

This skill reviews code. To work through comments reviewers already left on a PR, use `/reviews`.

## Step 1: pick what to review

First find the base branch, which every form below uses:

```bash
base=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD)   # e.g. origin/main
[ -n "$base" ] || { git rev-parse --verify --quiet origin/main >/dev/null && base=origin/main || base=origin/master; }
git fetch --quiet origin "${base#origin/}"
```

Arguments (`/code-review <arg>`, optional):

- **No arg** → this branch's change against its base, including uncommitted work:
  ```bash
  git diff "$(git merge-base HEAD "$base")"        # committed + uncommitted, tracked files
  git status --porcelain                            # untracked files: read new ones too
  ```
  On the default branch with no changes, say there is nothing to review and stop.
- **PR number or URL** → `gh pr view <n> --json number,title,body,baseRefName,headRefName,headRefOid,files`
  and `gh pr diff <n>`. Read the files at the PR's head: `gh pr checkout <n>` only if the working
  tree is clean and the user is fine leaving this branch; otherwise read them with
  `git show <headRefOid>:<path>` after `git fetch origin pull/<n>/head`.
- **Branch name** → `git fetch --quiet origin <branch>`, then
  `git diff "$(git merge-base origin/<branch> "$base")" origin/<branch>`.
- **Path(s)** → limit the review to those files within the change.

Optional flags: `--max <n>` (default 10 findings), `--fix` (apply the fixes after reporting).

Also read the PR description or the commit messages: a bug is often "the code doesn't do what the
author said it does".

## Step 2: read the change in context

For every changed hunk, read the whole function around it and the callers or callees the change
affects. A diff alone hides most bugs: the broken caller is usually in a file the diff didn't
touch. Search the repo (`rg`, `git grep`) for other uses of anything whose behaviour or signature
changed.

Read the repo's own rules too (`AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md`) if they exist. A
change that breaks a stated rule of the repo is a finding.

## Step 3: hunt for real bugs

Look for things that make the program do the wrong thing:

- Logic errors: wrong condition, inverted check, off-by-one, wrong variable, missed case.
- Broken contracts: a changed signature, return shape or default that existing callers still
  rely on.
- Error handling: a failure that is swallowed, a promise not awaited, a resource never closed.
- Data: null/undefined paths, wrong types at a boundary, unsafe parsing, timezone or unit mix-ups.
- Concurrency and state: races, stale caches, shared mutable state, non-idempotent retries.
- Security slips that are plain bugs (unescaped input, missing auth check). For a full security
  pass use `/security-review`.
- Tests that don't test what they claim, or that the change silently broke.

Not findings: style, naming, formatting, "could be cleaner" (that is `/simplify`), and anything
a linter or the typechecker already catches.

## Step 4: verify every finding

Before a finding goes in the report, try to prove it wrong:

- Trace the actual path with real values. Does the bad input really reach this line?
- Check whether a caller, a guard, a type or a test already prevents it.
- If cheap, show it: run the relevant test, or a one-line script, and quote the output.

Drop what doesn't survive. Mark what you could not fully confirm as **plausible**, and say what
would confirm it. Never present a guess as a confirmed bug.

## Step 5: report

Rank by how much damage the bug would do, worst first. Use this shape:

```markdown
**Reviewed <what> (<N files, +A/−D>). <K> findings.**

1. **<one-line claim>** (`path/to/file.ts:42`) — confirmed | plausible
   - What goes wrong: <concrete input or state → wrong result>
   - Evidence: <the lines, the call path, or the test output>
   - Fix: <the smallest change that fixes it>
```

If nothing survived, say so in one line, and list what you checked so the user knows the review
was real. Don't pad the list to look thorough.

## Optional: `--fix`

Only when the user passed `--fix` or asks after the report: apply the fixes for confirmed findings,
one at a time, then run the repo's typecheck and the tests closest to the change. Report what you
changed and what the checks said. Never commit or push from this skill.

## Hard rules

- Read-only unless `--fix`. Never commit, push, comment on the PR, approve or merge.
- Every finding has a `file:line` and evidence. No evidence, no finding.
- Don't run the whole test suite or anything slow, costly or with side effects (deploys, migrations,
  network calls to production) to prove a point.
