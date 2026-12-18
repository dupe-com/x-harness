---
name: reviews
description: Address the review comments already left on a GitHub PR (current branch, or a PR number/URL/branch). Fixes what is actionable, replies, resolves threads, posts a summary. Use for /reviews or "address PR feedback".
allowed-tools: Bash, Read, Edit, Write, Grep, Glob, TodoWrite, Agent, AskUserQuestion
---

# Reviews

Dispatch PR review feedback to a background agent. The main thread resolves the target PR and
clears preflight, then hands the whole fetch → fix → reply → resolve → summarize run to a
subagent and returns immediately. You stay free to work while it runs; the agent reports back
when it finishes.

Splitting it this way keeps the noisy part out of the main context: a real review run is dozens
of `gh api` payloads, diff hunks and file reads, and none of that needs to live in your session.

## When to use

User typed `/reviews`, or asked something like "address review comments", "go through PR
feedback", "handle the review on #3239", "respond to the inline comments".

## Execution mode

- **Default: background.** Launch the subagent, tell the user it's running, end the turn.
- **`--wait`** → run in the foreground instead: read `references/playbook.md` yourself and
  follow it inline. Use this when the user wants to watch each decision, or when the PR has
  only one or two comments and dispatching costs more than doing it.
- Don't ask which mode. Background is the default answer; `--wait` is the opt-out.
- **No subagent tool?** Some hosts (agy, some Codex setups) have no way to launch a background
  agent. Then run in the foreground as if `--wait` was given, and say so in one line.

This skill handles comments people and bots *already left*. To review a diff yourself and find
bugs, that is `/code-review`, a different skill.

## Step 1 — Resolve the target PR (main thread)

Argument forms (`/reviews <arg>` or no arg):

- **No arg** → current branch's PR:
  `gh pr view --json number,url,headRefName,baseRefName,state,isDraft,reviews`
- **Number** (e.g. `3239`) → `gh pr view 3239 --json ...`
- **URL** → extract the number, same as above
- **Branch name** → `gh pr view feature/foo --json ...`

Ask for the same fields in every form. `reviews` is what makes the draft check below decidable —
`isDraft` alone can't tell you whether anyone has reviewed yet.

Resolve `OWNER/REPO` from `gh repo view --json owner,name`. If `gh-axi` is installed (`command -v gh-axi`), you may use it in place of `gh`. Otherwise use `gh`.

**Stop and ask — do not dispatch — if:**

- The PR is `MERGED` or `CLOSED` (addressing review on a merged PR is almost always wrong).
- The PR is `DRAFT` and has no reviews yet.
- The current branch is `main`/`master` and no arg was given.
- No PR exists for the current branch.

## Step 2 — Preflight the local checkout (main thread)

```bash
git status --porcelain=v1 -b
git rev-parse --abbrev-ref HEAD

# In-progress rebase / merge / cherry-pick — a paused one can leave a clean worktree,
# so `git status` above is not enough to rule it out. Any output here means stop.
git_dir=$(git rev-parse --git-dir)
for p in "$git_dir"/rebase-merge "$git_dir"/rebase-apply "$git_dir"/MERGE_HEAD "$git_dir"/CHERRY_PICK_HEAD; do
  [ -e "$p" ] && echo "$p"
done
```

- **Working tree dirty** → ask whether to stash, commit, or proceed. Don't dispatch an agent
  that will mix unrelated changes into the review-fix commit.
- **Not on the PR's `headRefName`** → ask before checking it out. The user may be intentionally
  addressing reviews from a different worktree.
- **Mid-rebase / mid-merge / mid-cherry-pick** (the loop above printed anything) → stop. Finish
  that first. In a worktree, `git rev-parse --git-dir` is what resolves these paths correctly —
  they do not live under the top-level `.git` directory.

These checks live here, in the main thread, precisely because they need the user. A background
agent cannot ask — so everything that might need a human decision gets settled before dispatch.

## Step 3 — Dispatch (main thread)

Launch it with whatever subagent-launching tool the current host provides — `Agent`, `Task`,
`spawn_agent` — as you normally would for any delegated task. This skill is shared between
Claude Code, Codex, Antigravity (agy), OpenCode and Cursor, so the shape below is the Claude
example, not the required call: keep the prompt, adapt the wrapper.

```typescript
Agent({
  description: "Address PR review feedback",
  subagent_type: "general-purpose",
  prompt: `Address the review feedback on PR #<NUM> (<OWNER>/<REPO>) end to end.

Read <ABS_PATH>/references/playbook.md and follow it exactly. It is the full
procedure: fetch, triage, fix, reply, resolve, summarize.

Context already established — do not redo it:
- PR: #<NUM> — <url>
- Head branch: <headRefName>, base: <baseRefName>
- Worktree: <absolute path to the current worktree>. Work only in here.
- Preflight is clean: on the right branch, working tree clean, no rebase in progress.
- Constraints from the user's invocation: <verbatim, or "none">

You are running in the background and CANNOT ask the user anything. Anything the
playbook says to escalate, put in the Escalations section of your final report and
move on — never block, never guess. Return the report in the exact format the
playbook's "Final report" section specifies.`,
})
```

Substitute `<ABS_PATH>` with the absolute path of the directory this SKILL.md was loaded from
(for a user-level install that is usually `~/.agents/skills/reviews`, expanded). A relative path
breaks as soon as the agent's working directory differs from yours.

Pass through anything the user attached to the invocation — "don't push", "leave the
formatting nits", "only the threads from Sam", "commit but let me review before it goes up".
The agent only knows what this prompt tells it, and the playbook's default is to commit and push
a clean run; an instruction you drop here is an instruction it will contradict. Quote it verbatim
rather than paraphrasing, and write "none" when there was nothing.

Omit `model` — review work is judgment-heavy, so it inherits the session model rather than
routing down.

Then tell the user, in one line, that the review is running in the background and that the
agent owns this worktree until it reports — avoid editing files here in the meantime, or the
agent's commit will pick up your changes.

**End the turn.** Do not poll, do not wait, do not call TaskOutput. The completion notification
arrives on its own.

## Step 4 — Relay the report (when the agent finishes)

The agent's final report is not shown to the user, so relay it:

1. Lead with the one-line outcome: `N comments on PR #<num>: K fixed, L replied-only, M won't-fix, P escalated.` Include whether it pushed, and the summary comment URL.
2. Then surface every **escalation** in full — these are the items that were waiting on the
   user the whole time. For each: the comment URL, what the reviewer asked, and what the agent
   recommends. Ask for the call on each.
3. Once the user decides, either handle the remaining items inline (they're few, and the
   context is already in front of you) or dispatch a second pass for the same PR with the
   decisions included in the prompt.

## Hard rules for the dispatcher

- **Never dispatch past a failed preflight.** A dirty tree or wrong branch is a user decision,
  not something to work around.
- **Never dispatch two review agents for the same PR at once** — they'd collide on the same
  files and branch.
- **Never report the review as done** until the completion notification actually arrives. If the
  user asks in the meantime, say it's still running.
- **Never invent the agent's findings.** Relay what the report says.
