---
name: done
description: "Answer \"are we done here?\" for this session. Checks for uncommitted or unpushed work, the PR's state, unfinished tasks and other live sessions in this folder, then says whether it is safe to exit. After one yes (or with /done clean), removes a finished worktree and its local branch. Use for /done, \"are we done?\", \"can I exit and clean up?\"."
argument-hint: "[clean]"
---

# /done: is this session finished, and can it be cleaned up?

The user wants a straight answer to "are we done here? can I exit and clean up?" Give it in a few
lines, based on what the commands below print and on this conversation. Do not guess.

There are three possible answers:

- **Finished.** The work is done and nothing would be lost. Offer to clean up.
- **Safe to exit, but not finished.** Nothing would be lost, but something is still open, such as a
  PR waiting for review or a follow-up step. Say what it is and how to pick it up later.
- **Not safe to exit.** Exiting or cleaning up now would lose work. Say what and how to save it.

`/done clean` means the user has already said yes to cleanup: skip the question in step 4, but only
when the answer is **Finished** and every check in step 4 passes. Ignored files such as
`.env.local` are not a reason to ask: every worktree has its own (custom ports, local settings),
and they go with the worktree. Name them in the closing line instead.

## 1. Gather the facts (run these in parallel)

If this folder is not a git repository (`git rev-parse` fails), skip the git and PR checks and say
so. Answer from the conversation (step 2) and the live-session check, and there is nothing to clean
up in step 4.

```bash
git rev-parse --show-toplevel
git rev-parse --path-format=absolute --git-dir --git-common-dir   # different paths: a linked worktree
git branch --show-current                                         # empty: detached HEAD
git symbolic-ref --quiet --short refs/remotes/origin/HEAD          # default branch, e.g. origin/main
git status --porcelain=v1 -b
git stash list
git worktree list --porcelain
git status --porcelain=v1 --ignored=matching                       # "!!" lines: ignored files
x-harness handoff status --cwd "<the folder this session started in>"  # start folder's handoff note, not shell cwd
```

Other live agent sessions in this folder (any harness, any account). This lists agent programs
whose working folder is this worktree or a folder inside it, leaving out this session and its
parents:

```bash
command -v lsof >/dev/null || echo "LSOF-MISSING: could not check for other sessions"
wt=$(git rev-parse --show-toplevel)
mine=" $(p=$$; while [ "$p" -gt 1 ]; do printf '%s ' "$p"; p=$(ps -o ppid= -p "$p" | tr -d ' '); done)"
lsof -nP -a -d cwd -c claude -c codex -c agy -c opencode -c cursor -c gemini -Fpcn 2>/dev/null \
  | awk -v wt="$wt" -v mine="$mine" '/^p/{p=substr($0,2)} /^c/{c=substr($0,2)}
      /^n/{n=substr($0,2); if ((n==wt || index(n, wt"/")==1) && index(mine," "p" ")==0) print p, c, n}' \
  | sort -u
```

Do not use `x-harness handoff candidates` for this: it leaves out sessions that are not in a
workstream, which is most single sessions. If it prints `LSOF-MISSING`, an empty result means
nothing: say you could not check, and treat it as unknown, not as "no other session".

Then, if there is an `origin` remote:

```bash
git fetch origin --quiet || echo "FETCH-FAILED"
if git rev-parse --verify --quiet '@{u}' >/dev/null; then
  git log --oneline '@{u}..HEAD'          # unpushed commits
else
  git log --oneline HEAD --not --remotes  # no upstream, or it is [gone]: commits on no remote branch
fi
gh pr view --json number,url,state,isDraft,mergedAt,headRefOid,reviewDecision,statusCheckRollup
```

If it prints `FETCH-FAILED` (offline, or sign-in failed), the remote-tracking branches may be out
of date, so the unpushed-commit and "already on the default branch" checks cannot be trusted. Say
the remote state is unknown, and do not clean up in step 4.

If `gh` is missing or not signed in, or the branch has no PR, say so and go on without PR facts.

If there is a PR, check that every local commit reached it. The PR's head may have been deleted
after the merge, so fetch it by PR number:

```bash
git fetch origin pull/<number>/head --quiet
git merge-base --is-ancestor HEAD <headRefOid> && echo in-pr || echo NOT-in-pr
```

Read the facts like this:

- **Uncommitted or untracked files** (lines in `git status` other than the `##` line): would be lost.
- **Stashes**: count only those whose message names this branch (`On <branch>:` or
  `WIP on <branch>:`). Stashes are shared by every worktree of the repo, so a stash for another
  branch is not this session's.
- **Unpushed commits, or commits not in the PR**: would be lost when the branch is deleted. When
  there is a PR, the `in-pr` check decides this, not the two `git log` commands. After a merge,
  GitHub often deletes the remote branch: `git status` then shows the upstream as `[gone]`,
  `@{u}` fails, and `--not --remotes` lists every commit of a squash-merged branch even though
  they are all in the PR. Use the `git log` commands only when there is no PR.
- **Other live sessions in this folder**: any line the `lsof` check prints. Sessions on another
  account or in another harness count too.
- **Ignored files** (`!!` lines): `git status` never shows them, but removing the worktree deletes
  them. Leave out folders that can be rebuilt (`node_modules/`, `dist/`, `build/`, `.next/`,
  `.turbo/`, `coverage/`, caches). Anything left, such as `.env.local`, local config or data
  files, is not a blocker. Name it in the cleanup question in step 4 or, with `/done clean`, in
  the closing line.
  Keep `--ignored=matching`, which prints one line per ignored folder. Adding
  `--untracked-files=all` prints every file inside `node_modules/` (589,904 lines in one large
  repo), and the cut-off output can hide the `.env.local` this check is for.
- **Handoff note**: if this session wrote one and `x-harness handoff status` shows it not yet picked
  up, the next session will continue from it. That is fine, not a blocker.

## 2. Check the conversation

Some things only this session knows. Look back through the conversation for:

- Tasks or todo items that are not completed.
- Things you said you would do ("next I'll...", "once CI passes I'll...") that you did not do.
- A question you asked the user that they never answered.
- Programs this session started that are still running: dev servers, watchers, background shells,
  background agents.
- Post-merge steps. If the PR is merged, check whether `/post-merge` ran in this session. If it
  did not, that is an open item ("run `/post-merge <number>`"), unless the PR changed only docs or
  tests.
- Anything the user asked for along the way that was dropped, such as a Slack message or a ticket
  update.

## 3. Answer

Lead with the verdict in bold, then at most five short lines, most important first. Each line says
what is open and the one action that closes it. For example:

```
**Not safe to exit.** Two things would be lost:
- 3 uncommitted files in apps/web (the filter-chip fix). Commit them, or say "discard".
- 1 commit that never reached PR #5123. Push it.
```

```
**Safe to exit, but not finished.** PR #5123 is open, checks are green, and it is waiting for review.
Nothing would be lost. To pick it up later, run /handoff now, or open a new session here and ask
where we left off.
```

```
**Finished.** PR #5123 is merged, /post-merge ran, nothing is uncommitted, and no other session is
using this folder.
```

Write it in plain words. Do not list checks that passed unless the answer is **Finished**, where one
line saying what was checked is enough.

## 4. Clean up (only when the answer is Finished)

What cleanup means depends on where the session is:

- **A linked worktree** (from step 1, git-dir and git-common-dir differ): remove the worktree and
  delete its local branch.
- **The repo's main checkout, or the default branch**: never remove or delete anything. Say there
  is nothing to clean up and the user can exit.

Before cleanup, all of these must hold. If one fails, do not clean up; say which one and why:

- The PR is merged. With no PR, the branch's commits must already be on the default branch
  (`git branch -r --contains HEAD` lists `origin/<default>`).
- Nothing uncommitted or untracked, no stash for this branch, and every local commit is in the PR.
- `git fetch origin` succeeded, so the remote facts are current.
- The live-session check ran (`lsof` exists) and found no other session in this worktree.

**Ask once,** naming exactly what will go, unless the user typed `/done clean`:

> Remove the worktree `<path>` and delete the local branch `<branch>`? This also deletes these
> ignored files: `apps/api/.env.local`.

Leave out the last sentence if step 1 found no such ignored files.

Stop any program this session started that is still running (by its own task or process id) in
the same step. Never stop a program this session did not start.

After the yes (or right away with `/done clean`):

1. Run `git status --porcelain`, `git status --porcelain=v1 --ignored=matching`, and the
   live-session check from step 1 once more, right before removing anything. Another session may
   have started here while the user was deciding. If anything changed, a new non-rebuildable
   ignored file or folder shows up (same filtering as step 1), a session now shows up, or `lsof` is
   missing, stop and report it.
2. Find the main checkout: the first `worktree` line of `git worktree list --porcelain`. From
   here on, run every git command as `git -C <main checkout> ...`. Once the worktree is removed,
   the shell is left in a deleted folder and a plain `git` command fails with "Unable to read
   current working directory".
3. Remove the worktree. If the repo has its own command for this (named in its `AGENTS.md` or
   `CLAUDE.md`, or a `remove` script in the `package.json` of the folder that holds the
   worktrees), use it. Such scripts often also free ports or other local resources. Read it first:
   - A flag that only skips its own yes/no prompts is fine, since the user already said yes and
     you cannot answer a prompt. Without it, the script may wait forever.
   - Never pass a flag that makes git drop changes (`git worktree remove --force` underneath).
   - If the script also deletes the branch, skip step 4.

   With no such command:

   ```bash
   git -C <main checkout> worktree remove <worktree path>
   ```

   If git refuses, stop and report what it said. Do not add `--force`.
4. Delete the local branch. A merged PR is often squash-merged, so `git branch -d` refuses even
   though the work is safe. Use `git -C <main checkout> branch -D <branch>` only because step 1
   showed every local commit is in the merged PR; otherwise use `branch -d`.
5. Leave the remote branch alone. GitHub usually deletes it on merge, and deleting it by hand is
   not part of this skill.

End with one line: what was removed (including any ignored files named in step 1), and that the
user can now exit the session (`/exit` in Claude Code). Do not start other work after this: the session's folder is gone.

## Hard rules

- Never discard uncommitted work, drop a stash, or reset anything. Those need the user to ask for
  that exact action.
- Never use `git worktree remove --force` or delete the default branch or the main checkout.
- Never push, merge, or close a PR from this skill.
- Never close, stop or message another session. If one is using this folder, say so and leave it.
- Never clean up when the answer is not **Finished**, even with `/done clean`.
