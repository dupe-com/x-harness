---
name: ship
description: Commit the current work, push the branch and open a GitHub PR (or update the open one). Never merges. Use for /ship or "commit, push and open a PR".
metadata:
  x-harness-skip: claude
---

# Ship

Get the work onto GitHub as a pull request: commit it, push the branch, and open the PR (or push
to the one that is already open). This skill never merges. Merging is always the user's call.

Claude Code has its own built-in `/ship`; x-harness installs this skill only for the other
harnesses (agy, Codex, OpenCode, Cursor).

## Step 1: preflight

```bash
git status --porcelain=v1 -b
git rev-parse --abbrev-ref HEAD
base=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD)   # e.g. origin/main
[ -n "$base" ] || { git rev-parse --verify --quiet origin/main >/dev/null && base=origin/main || base=origin/master; }
gh pr view --json number,url,state,isDraft 2>/dev/null   # is there a PR for this branch already?
```

Stop and ask the user if:

- A rebase, merge or cherry-pick is in progress (`git rev-parse --git-dir` holds `rebase-merge`,
  `rebase-apply`, `MERGE_HEAD` or `CHERRY_PICK_HEAD`).
- HEAD is detached.
- There is nothing to commit and nothing to push.
- The branch's PR is already merged or closed.

**On the default branch** (the one `$base` points to, such as `main`, `develop` or `trunk`, and also any `main` or `master`): never commit there. Create a branch first,
named from the change (`git switch -c <type>/<short-name>`, e.g. `fix/cart-total-rounding`), and
tell the user the name.

## Step 2: check what goes in

Look at every changed and untracked file (`git status`, `git diff`). Then:

- **Secrets:** never commit `.env` files, keys, tokens, credentials or `settings.local.json`-style
  personal files. If one is staged or untracked in the change, leave it out and tell the user.
- **Strays:** leave out build output, logs, scratch files and anything unrelated to this change.
  If you're unsure whether a file belongs, ask.
- Stage files by name (`git add <paths>`), not `git add -A`.

If the repo has a quick check (typecheck, lint, the tests next to the change, per its `AGENTS.md`
/ `CLAUDE.md` or `package.json`), run it. If it fails, stop and report instead of shipping broken
code, unless the user said to ship anyway.

## Step 3: commit

Write the message in the repo's style (`git log --oneline -10` shows it). A short subject line
that says what changed, then a body that says why. Follow any commit trailers the repo or the
user's instructions ask for. Never use `--no-verify`; if a hook fails, fix the cause or report it.

## Step 4: push

```bash
git push -u origin HEAD
```

Never force-push. If the push is rejected because the remote moved, stop and tell the user (they
may want `/rebased`).

## Step 5: open or update the PR

- **PR already open** → the push updated it. Update the description only if the change grew
  beyond what it says.
- **No PR** → open one against the default branch:
  ```bash
  gh pr create --base "${base#origin/}" --title "<title>" --body "$(cat <<'BODY'
  <body>
  BODY
  )"
  ```
  Add `--draft` if the user said the work isn't ready.

The PR body opens with a plain-language summary a non-engineer can follow (what changes for
people, and why), then the technical detail: what changed, how it was tested, and anything a
reviewer should look at closely or that is still open. Use the repo's PR template if it has one.

## Step 6: report

One or two lines: the PR link, the branch, the commit(s) pushed, the checks you ran and their
result. If CI is running, say so and give the checks link (`gh pr checks <n>`); don't wait on it
unless the user asks.

## Hard rules

- **Never merge**, never enable auto-merge, never approve, never close the PR.
- Never force-push, never push to the default branch, never skip hooks.
- Never commit secrets or files unrelated to the change.
