# Reviews playbook

The full procedure for addressing PR review feedback. Loaded by the `reviews` skill: normally
read by the background agent it dispatches, or read inline by the main thread under `/reviews
--wait`.

**This is not a standalone skill.** It assumes the caller has already resolved the target PR and
cleared preflight — the right branch is checked out, the working tree is clean, no rebase is in
progress, and the PR is open. See `../SKILL.md` for that half.

## First: can you ask the user?

The two execution modes differ in exactly one way — what happens when an item needs a human
decision. Everywhere below that says *escalate*, read it through this section.

**Background (the default).** There is no one to answer a question.

- **Never block.** Anything this playbook marks as needing the user goes into the **Escalations**
  section of your final report, and you move on to the next comment.
- **Never guess in its place.** An escalated item means the code stays as it is, the thread stays
  unresolved, and the user decides later. A wrong change on a reviewer's request is far worse than
  an item that waits.

**Foreground (`--wait`).** The user is right there, so *ask instead of escalating* — that is the
whole point of the mode. Put the decision to them (`AskUserQuestion` when the options are
enumerable, or the host's equivalent), then carry it out: apply the change, or reply and resolve with their rationale, or
leave it. An item only reaches the final report's Escalations section if they decline to decide.
Everything else in this playbook — triage, fixes, replies, resolutions, the summary comment — is
identical in both modes.

Your context variables: `$OWNER`, `$REPO`, `$NUM` come from the dispatch prompt in background
mode, and from Step 1 of `../SKILL.md` under `--wait`.

## Fetch all feedback

Run these in parallel — they're independent reads:

```bash
# Top-level reviews (the "Approve / Request changes / Comment" submissions, plus their summary body)
gh api "repos/$OWNER/$REPO/pulls/$NUM/reviews?per_page=100"

# Inline review comments (line-by-line — these are the ones with path + line + diff_hunk)
gh api "repos/$OWNER/$REPO/pulls/$NUM/comments?per_page=100"

# Issue/conversation-tab comments (top-level chat on the PR)
gh api "repos/$OWNER/$REPO/issues/$NUM/comments?per_page=100"

# Review threads with resolved state — GraphQL is the only way to get this
gh api graphql -f query='
  query($owner:String!, $repo:String!, $num:Int!) {
    repository(owner:$owner, name:$repo) {
      pullRequest(number:$num) {
        reviewThreads(first:100) {
          pageInfo { hasNextPage endCursor }
          nodes {
            id
            isResolved
            isOutdated
            comments(first:50) {
              totalCount
              pageInfo { hasNextPage endCursor }
              nodes { id databaseId author { login } body path line originalLine diffHunk url }
            }
          }
        }
      }
    }
  }' -F owner="$OWNER" -F repo="$REPO" -F num=$NUM
```

The GraphQL `reviewThreads.nodes[].id` is the **thread ID** needed for `resolveReviewThread`. The `comments.nodes[].databaseId` matches the REST `id` on inline comments — use this to bridge the two APIs.

**Check for truncation before you triage — a silently dropped page is feedback you never answer.** For most PRs one page is enough, but confirm rather than assume:

- **REST** — a full 100 items back means there may be more. Rerun that call with `--paginate`.
- **GraphQL threads** — `reviewThreads.pageInfo.hasNextPage`.
- **GraphQL comments within a thread** — `comments.totalCount > 50`, or that thread's
  `comments.pageInfo.hasNextPage`. Long threads hit this well before the thread count does.

To page a GraphQL connection, add an `$endCursor: String` variable to the query and pass it as
`after: $endCursor` on the capped connection; with that exact variable name, `gh api graphql
--paginate` loops the pages for you. Nested connections (a single thread's comments) don't
auto-paginate — re-query that one thread by `id` with a raised `first:` or an explicit `after:`.

## Triage

Build a working list and keep it updated as you go — you'll need it verbatim for the final
report. For each comment:

**Skip:**
- Threads where `isResolved == true`.
- Comments authored by the PR author (you / the user) — those are replies, not asks.
- Bot comments unless they are review bots (Copilot, `claude[bot]`, Codex, CodeRabbit and the like) making concrete suggestions (those count).
- Outdated threads (`isOutdated == true`) where the line no longer exists — note for the summary as "no longer applicable" but don't try to fix.
- Pure approvals ("LGTM", `state: APPROVED` with empty body and no inline asks).
- Record comments that are not asks: a review bot's overall summary or a pre-PR report posted as a
  comment (often tagged with an HTML marker such as `<!-- claude-pr-review -->`). Read them for
  context, but only their concrete, line-level asks count as items.

**Merge duplicates:** when two reviewers (say Copilot and Claude) flag the same line for the same problem, it is one item. Fix it once, say in the summary that both flagged it, and reply on and resolve both threads. Two bots asking for different fixes on the same line is a disagreement: escalate it.

**Categorize the rest:**
- **Actionable** — clear code change requested ("rename this", "this should be `Promise.all`", "missing null check"). Make the change.
- **Question** — reviewer is asking for clarification ("why this approach?", "is this safe?"). Reply, don't change code.
- **Suggestion you disagree with** — escalate. Don't silently dismiss, and don't apply a change
  you think is wrong.
- **Ambiguous** — can't tell what they want. Escalate. Do not pick the likelier reading.
- **Out of scope** — valid but belongs in a follow-up. Reply saying so, and escalate the
  follow-up issue for the user to open. Never open an issue unprompted.

## Address actionable comments

For each one:

1. Read the surrounding code (use `path`, `line`, and `diffHunk` from the inline comment payload to locate exactly what they're pointing at).
2. Read the comment carefully — reviewers often link to other code, paste suggested diffs, or reference related comments. Honor suggested diffs (`suggestion` blocks) when they're correct.
3. Make the change with `Edit`.
4. Track in a running list: `{ commentId, threadId, file, line, what_changed }`.

**Don't batch-edit blindly.** Each comment is a separate decision. If two comments contradict,
change neither and escalate both as one item.

**A review with no actionable comments is a normal outcome**, not a failure — all questions, all
escalations, all nits you replied to and left. Check before you commit, and if `git status
--porcelain` is empty, skip the rest of this section entirely: no sanity pass, no commit, no push.
Go straight to the replies, and say "no commit — nothing needed changing" in the report. Never run
`git commit` on an empty index to find out; it exits non-zero and you'll be debugging a
non-problem instead of finishing the replies, the summary and the report.

With changes in hand, run a quick sanity pass on the affected packages:
- Run the repo's own typecheck or lint for the touched package. Find the command in the repo's
  `AGENTS.md` / `CLAUDE.md` or its `package.json` scripts (for example `bun typecheck`,
  `npm run typecheck`, `tsc --noEmit`); don't guess one that isn't there.
- If the change touches tests or business logic the user explicitly cited, run the relevant test file (not the full suite)

Then commit locally with a clear message:

```bash
git add <changed files>
git commit -m "$(cat <<'EOF'
review: address feedback from PR #<NUM>

<bullet list of what changed, one line per comment>
EOF
)"
```

**Push when the committed work stands on its own.** If the sanity pass is clean and every change
you committed is uncontroversial, push to the PR branch — that's what makes the replies' commit
references and thread resolutions visible to reviewers.

An open escalation does **not** by itself block the push: an item you deliberately left untouched
is independent of the fixes you did make. Hold off only when the escalation could change code you
already committed, when the fixes touch logic you weren't sure about, when the sanity pass was
skipped or failed, or when the dispatch prompt said the user wants to review commits first. If you
don't push, say why in the report — the user pushes.

## Reply to comments

Reply when it adds value for *other reviewers* — not for the original commenter, who'll see the resolution on their own:

- **Worth replying:** explanation of the fix's approach (esp. if the fix is non-obvious), pointer to the commit/line where the fix landed, "good catch — also fixed the same issue in X", a "won't fix because Y" rationale, or answers to direct questions.
- **Skip the reply:** trivial typo fixes, formatting nits, anything where the diff itself is self-explanatory. A wall of "addressed" comments is noise.

Reply at the thread level via GraphQL — this is the default path (you already have the thread IDs from the fetch step):

```bash
gh api graphql -f query='
  mutation($threadId:ID!, $body:String!) {
    addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}) {
      comment { id url }
    }
  }' -F threadId="$THREAD_ID" -f body="$BODY"
```

The REST reply endpoint (`POST repos/$OWNER/$REPO/pulls/$NUM/comments/$COMMENT_ID/replies`) intermittently 404s on valid comment IDs — don't debug it, just use the GraphQL mutation above.

Keep replies short. One or two sentences. Reference the commit SHA when useful (`fixed in abc1234`).

## Resolve threads

Resolve a thread once it's handled (code changed + optional reply posted), or once the user has explicitly said "won't fix" with a reply explaining why.

```bash
gh api graphql -f query='
  mutation($threadId:ID!) {
    resolveReviewThread(input:{threadId:$threadId}) {
      thread { id isResolved }
    }
  }' -F threadId="$THREAD_ID"
```

**Do not resolve threads:**
- That you didn't address.
- That you escalated.
- That belong to a reviewer who explicitly requested the author resolve them — some teams treat
  the reviewer as the resolver. If the PR has a `CODEOWNERS`, or past PRs show a pattern of the
  reviewer resolving, leave the thread open and note it in the report instead.

## Collect the escalations

Everything that needed the user goes into the final report instead. For each, capture the comment
URL, what the reviewer asked, and your recommendation — the main thread will put the question to
the user with only your report in front of it, so a bare "this was ambiguous" is useless:

- **Ambiguous** → the two or three readings you can see, and which one you'd pick and why.
- **Disagreed with** → your reasoning, and whether you'd push back, accept, or punt.
- **Out of scope** → the follow-up issue title and body you'd open. Don't open it.
- **Contradictory pair** → both comments, and what the conflict actually is.

Leave their threads unresolved and their code untouched. **Do not guess** — a wrong code change on
a reviewer's request is far worse than an item that waits for an answer.

## Post the summary comment

After all decisions are made and changes committed, post one summary comment to the PR. Format:

```markdown
## Review feedback addressed

Thanks for the review! Here's what was addressed in <commit-range>:

### Fixed
- **`path/to/file.ts:42`** — <one-line description> ([comment](url))
- **`path/to/other.ts:88`** — <one-line description> ([comment](url))

### Won't fix (with rationale)
- **`path/to/x.ts:10`** — <reason> ([comment](url))

### Follow-up
- <thing> — <one-line description>, to be opened as a separate issue ([comment](url))

### Still open
- **`path/to/y.ts:20`** — <what's being decided> ([comment](url))

<optional: anything else worth flagging — e.g. "I also fixed the same pattern in X, Y, Z while I was there">
```

Post it with:

```bash
gh pr comment $NUM --body "$(cat <<'EOF'
<rendered summary>
EOF
)"
```

Drop any section that would be empty. The **Still open** section is how reviewers learn that an
item was seen and is being decided rather than ignored — include it whenever you escalated
something, but state only what's being decided, never a guess at the answer.

Skip the summary entirely if there were ≤2 small items handled and nothing was escalated —
individual replies suffice and avoid noise.

## Hard rules

- **Only push to the PR's head branch**, and only after a clean sanity pass — never force-push, never push to any other branch.
- **Never close, merge, approve, or dismiss-review** the PR.
- **Never delete or edit other people's comments.**
- **Never resolve a thread you didn't address** or that you escalated.
- **Never open issues, and never act on an escalated item.** Escalating means you stop there.
- **Never work outside the worktree you were given**, and never touch files unrelated to the
  comments you're addressing.
- **Never silently disagree** — if a reviewer's suggestion is wrong, post a reply explaining why and let them respond. Don't just resolve and move on.
- **Quote reviewer comment text in your replies** only if needed for clarity — don't echo their full comment. They wrote it; they can read it.
- **Don't batch-resolve at the end** — resolve each thread immediately after addressing it, so the PR view stays accurate during the run.
- **If `gh` returns 403 / 404**, the user likely needs to re-auth (`gh auth refresh -s repo,read:org`) or doesn't have write access to that repo. Stop and report that — don't retry around it.

## Final report

Your report is the only thing that reaches the user — the main thread relays it and nothing else.
Return exactly this shape:

```markdown
**PR #<num> — N comments: K fixed, L replied-only, M won't-fix, P escalated.**
Commit <sha>. Pushed. / Not pushed — <reason>. / No commit — nothing needed changing.
Summary comment: <url> (or: skipped — <reason>)

### Fixed
- `path/to/file.ts:42` — <what changed> ([comment](url))

### Replied only
- `path/to/other.ts:88` — <what you told them> ([comment](url))

### Won't fix
- `path/to/x.ts:10` — <rationale> ([comment](url))

### Escalations — need the user
1. **<short title>** ([comment](url))
   - Reviewer asked: <one line>
   - Why it stopped here: ambiguous / disagreed / out of scope / contradictory
   - Recommendation: <what you'd do, and why>

### Not applicable
- <outdated or already-resolved threads you skipped>
```

Drop empty sections. If there were no escalations, say so explicitly on the first line — that's
the signal the main thread needs to close the loop rather than ask the user anything.
