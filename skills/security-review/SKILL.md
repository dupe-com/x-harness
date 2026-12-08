---
name: security-review
description: Security review of the pending changes on the current branch (or a PR). Reports only high-confidence, exploitable issues with file:line and a fix. Use for /security-review.
metadata:
  x-harness-skip: claude
---

# Security review

Check the change for security holes that someone could actually use. The goal is a short list of
real, exploitable problems, not a checklist of everything that could in theory go wrong. A false
alarm costs the team time and trust, so only report what you are confident about.

Claude Code has its own built-in `/security-review`; x-harness installs this skill only for the
other harnesses (agy, Codex, OpenCode, Cursor).

## Step 1: find the change

Same as `/code-review`: no arg means this branch against its base, including uncommitted work;
a PR number or URL means `gh pr diff <n>`.

```bash
base=$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD || echo origin/main)
git diff "$(git merge-base HEAD "$base")"
git status --porcelain
```

## Step 2: understand the trust boundaries

Before judging any line, work out where untrusted input enters (HTTP handlers, webhooks, CLI args,
files, queues, LLM output, third-party APIs) and what it can reach (database, shell, file system,
templates, outbound requests, secrets). Read the existing auth and validation helpers so you know
what "safe" looks like in this repo.

## Step 3: look for exploitable issues

- **Injection:** SQL/NoSQL, shell commands, template or HTML (XSS), path traversal, header or log
  injection, prompt injection where model output drives tools or queries.
- **Auth and access:** a missing or weakened authentication or authorization check, an object
  fetched by ID without an ownership check (IDOR), privilege escalation, CSRF on state-changing
  routes.
- **Secrets and data:** secrets in code, logs, errors or client bundles; personal data exposed in
  responses or logs; weakened crypto, predictable tokens, missing signature checks on webhooks.
- **Requests and files:** SSRF via user-supplied URLs, unsafe redirects, unsafe deserialization,
  uploads without type or size limits that reach a dangerous sink.
- **Config:** CORS opened to everyone with credentials, security headers removed, debug modes or
  test backdoors left on, new dependencies that are unpinned or typo-squats.

Skip: denial of service and rate limiting (unless trivially exploitable), theoretical issues with
no path from untrusted input, missing hardening that isn't a hole, issues only in test files, and
anything already present before this change (mention those in one line at the end, if at all).

## Step 4: prove the path

For each candidate, trace a concrete path: this input, from this entry point, reaches this sink,
because nothing in between stops it. Check the framework's built-in protection (ORM parameters,
template auto-escaping, middleware) before you claim a hole. Drop anything you can't trace. Keep
only findings you would bet on (roughly 8 in 10 or better).

## Step 5: report

```markdown
**Security review of <what>: <K> findings.**

1. **<High|Medium>: <vulnerability type> in `path/file.ts:42`**
   - Exploit: <who sends what, and what they get>
   - Path: <entry point → … → sink, with file:line for each hop>
   - Fix: <the specific change>
```

High: exploitable by an outside attacker with real impact (data access, account takeover, code
execution). Medium: needs unusual conditions or has limited impact. Don't report Low.

If nothing qualifies, say "No high-confidence security issues found" and list the boundaries you
checked.

## Hard rules

- Read-only. Never commit, push, comment on a PR, or run exploits against real systems.
- Never paste secret values you find into the report; name the file and line only.
