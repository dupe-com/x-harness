---
name: post-merge
description: "Turn \"the PR merged\" into a checked done-state. Follows the repo's own post-merge checklist when it has one; otherwise builds one from the PR's changed files (migrations, env vars, infra, releases), checks the deploy, updates the ticket and names the next step. Never changes prod without a yes. Use for /post-merge, \"merged 1234\", \"I merged the PR\"."
argument-hint: "[PR number or URL]"
---

# /post-merge: what to do after a PR merges

Merging is often not the end. Migrations may need running, env vars may need setting, a deploy
may still be building, and the ticket may still say "In progress". This skill finds what is left
and works through it with the user.

## 0. Use the repo's own checklist if there is one

Look in the repo for its own post-merge skill. Run this as written, from inside the PR's repo:

```bash
if ! root=$(git rev-parse --show-toplevel); then
  echo "not in a git checkout: cd into the PR's repo and run this again"
else
  self="$HOME/.agents/skills/post-merge/SKILL.md"  # where x-harness installs this skill
  found=0
  for f in "$root"/.claude/skills/post-merge/SKILL.md "$root"/.agents/skills/post-merge/SKILL.md; do
    [ -f "$f" ] || continue
    if [ "$f" -ef "$self" ] || cmp -s "$f" "$self"; then continue; fi
    found=1
    echo "repo checklist: $f"
  done
  [ "$found" = 1 ] || echo "no repo checklist"
fi
```

It uses the shell's own `[ -f ]` test on purpose. Do not swap in `ls`: in many shells `ls` is an
alias (for example `eza --icons`) that fails on these arguments, and the failure looks exactly like
"no file". Act only on the line it prints:

- `repo checklist: <path>`: read that file and follow it instead of steps 1 to 6 below. It knows
  things about the repo that this general version cannot. In Claude Code, a user-level skill
  replaces a project skill with the same name, so this skill must hand over to the repo's version
  itself. The repo's file may name its own helper scripts or skills; use them as it says. If its
  checklist ends with a step that records the run (for example a marker file its hooks or status
  line read), do that step too: skipping it leaves them reminding everyone that post-merge has not
  run. Two lines that name the same file through a symlink are one checklist.
- `no repo checklist`: carry on with step 1. (A repo file that is this same general skill, linked
  or copied unchanged, does not count.)
- `not in a git checkout`: change into the repo the PR belongs to and run the check again before
  going on. Without it you cannot tell whether the repo has its own checklist.

## 1. Find the PR

Use the number or URL the user gave. Otherwise, the PR for the current branch
(`gh pr view`), and if there is none, the user's recently merged ones:

```bash
gh pr list --state merged --author @me --limit 5 --json number,title,mergedAt,url
```

Then:

```bash
gh pr view <number> --json number,title,url,state,mergedAt,mergeCommit,headRefName,body,files
```

If the PR is not merged, stop and say so.

## 2. Build the checklist

Go through the changed files and the PR description. Add an item for each that applies:

| Sign in the PR | Item |
|---|---|
| Database migration files (`migrations/`, `drizzle/`, `prisma/migrations/`, new `.sql` files) | Have the migrations run in production? |
| New or changed env var names (`.env.example`, env schema or config files, new `process.env.X` / `os.environ` reads) | Is each new variable set where the app runs? |
| Deploy or infra config (`Dockerfile`, `wrangler.toml`, `vercel.json`, `fly.toml`, Terraform, CI workflows) | Did the deploy pick it up? Do secrets need setting separately? |
| New scheduled jobs, queues or background functions | Are they registered or synced with the service that runs them? |
| A version bump in a published package | Does it need a release or publish step? |
| A feature flag or experiment | What is the rollout plan, and who turns it on? |
| A "post-merge", "after merge", "rollout" or "follow-up" section in the PR description | Each step listed there |
| Only docs or tests | Nothing beyond the deploy check |

Show the checklist to the user **before** doing anything. Mark every item that changes
production (migrations, env vars, secrets, releases, flag changes) as **needs your yes**, and do
not run it until the user says yes to that item.

## 3. Check the deploy

```bash
sha=<mergeCommit oid>
gh run list --commit "$sha" --json name,status,conclusion,url
gh api "repos/{owner}/{repo}/commits/$sha/status" --jq '.state, (.statuses[] | "\(.context): \(.state)")'
gh api "repos/{owner}/{repo}/deployments?sha=$sha" --jq '.[] | "\(.environment) \(.id)"'
```

For each deployment, `gh api repos/{owner}/{repo}/deployments/<id>/statuses --jq '.[0].state'`.
The combined status says `pending` when the commit has no statuses at all. If no status lines
follow it, nothing is running: rely on the workflow runs and deployments instead.
If something is still running, say so and offer to check again later. Do not wait in a loop. If
something failed, show the failing job's link and the first useful error lines.

## 4. Local tidy-up

- If the main checkout is clean, bring it up to date:
  `git -C <main checkout> pull --ff-only`. The main checkout is the first `worktree` line of
  `git worktree list --porcelain`. If it has changes, leave it and say so.
- Do not remove this session's worktree here. Once the checklist is done, suggest `/done`, which
  checks that nothing would be lost first.

## 5. Ticket

Find the ticket from the branch name or PR description (for example a Linear key like `ENG-123`).
If the tracker's tools are available, check its state. Many trackers move it to Done on merge by
themselves. If it is not done, offer to move it and to comment with the PR link and anything the
checklist turned up. Do not close a ticket that the PR only partly covers; say what is left
instead.

## 6. Report

End with the checklist, one line per item, each marked done, not needed, or **needs you** (with
the exact command or click). Then one **Next step**. If the team should hear about the change,
offer `/update-team`.

Never call the change shipped while a production item (migration, env var, secret, release) is
not confirmed.

## Hard rules

- Never run a migration, set an env var or secret, publish a release or change a flag without a
  yes for that item.
- Never merge, revert or force-push.
- Never paste secret values into the conversation.
