---
name: update-team
description: "Tell the team what just shipped or changed: drafts a short Slack message (new post or thread reply) and a ticket comment from this session's work and its PR, shows the exact text, and sends only after a yes. Without Slack or tracker tools, gives text ready to paste. Use for /update-team, \"post a slack update\", \"let the team know\", \"update the Linear ticket\"."
argument-hint: "[channel, thread link or ticket; what to announce]"
---

# /update-team: a short update for the people who care

The user wants to tell teammates what was done, usually right after a merge. Write a message they
would send themselves, show it, and send it only when they say yes.

## 1. Work out what to say

Sources, in this order:

- What the user asked for in their message ("let Felipe know the cache fix is live").
- This conversation: what changed, why, and anything people now need to do.
- The PR: `gh pr view [<number>] --json number,title,url,state,mergedAt,body`.
- The ticket named in the branch or PR, if the tracker's tools are available.

If the work is not merged or deployed yet, say that in the message instead of implying it is live.

## 2. Work out where it goes

- **Slack:** a channel or thread link the user gave. If they gave none, look for a Slack thread
  linked in the PR description, the ticket or this conversation, and ask before using it. A
  reply in the thread where the work was asked for is usually right. Before posting to a channel
  the user did not name, read its topic and description, and if they say this kind of message
  belongs elsewhere, tell the user instead of posting.
- **Ticket:** a comment on the ticket for this work, if there is one.

If you cannot tell where a message should go, ask in one line.

## 3. Draft

Slack message:

- At most about five short lines. Lead with what changed for the reader, in plain words, not how
  it was built.
- Then what they need to do, if anything, and any caveat (behind a flag, rolling out, known gap).
- End with the PR link, written as a link with a few words, not a bare number.
- Follow the repo's writing rules if it has them (its `AGENTS.md`, `CLAUDE.md` or a brand or
  writing guide they point to) and the user's own tone rules.
- No `@channel` or `@here`. Mention a person only if the user asked to.
- Only facts this session or the PR shows. No made-up numbers.

Ticket comment: two or three lines saying what was done, with the PR link, and anything left.
Change the ticket's state only if the user asks, or the work is merged and the ticket is clearly
fully covered. Even then, say you are doing it.

## 4. Show, then send

Show the exact text of each message and where it will go (channel or thread, ticket), then ask
one yes or no question.

- After a yes, send exactly that text. Post a thread reply as a reply, not a new message.
- After an edit request, redraft and show it again.
- Without Slack or tracker tools, give the text in a code block, ready to paste, and the link to
  paste it at.

End with links to what was posted.

## Hard rules

- Never post, comment or change a ticket without a yes for that exact text.
- Never post secrets, internal credentials, customer data or anything the user marked private.
