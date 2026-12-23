---
name: coordinator
description: Run a workstream Coordinator session across Antigravity (agy), Claude Code, Codex, OpenCode, and Cursor using x-harness. Use when coordinating multiple builder sessions in a workstream, maintaining structured workstream status (waiting/broken/in_flight/queued/done), reading board logs, handling human triage answers, or managing cross-harness builder handoffs.
---

# Workstream Coordinator (`x-harness`)

A Coordinator owns **one workstream** (e.g. `chat`, `frag`, `billing`) across any mix of harnesses (Antigravity, Claude Code, Codex, OpenCode, Cursor). Builders execute code changes in their own worktrees; the Coordinator tracks lanes, unblocks builders, logs decisions, surfaces concise human asks, and acts on human triage answers.

## 1. Session Setup

At the start of a Coordinator session:

1. Register with `role: "coordinator"` and your `workstream`:
   ```
   inbox_register(name: "<harness>-<ws>-coord", role: "coordinator", workstream: "<ws>", summary: "Coordinating <ws> workstream")
   ```
2. Inspect current state in one pass:
   - `coord_status(workstream: "<ws>")` — structured items (`waiting`, `broken`, `in_flight`, `queued`, `done`) + any pending `human_answers`.
   - `coord_sessions(workstream: "<ws>")` — live builders, states (`working`, `idle`, `stuck`, `needs_input`, `done`), PR URLs, and who-owes-whom reply/nudge status.
   - `inbox_check()` — unread builder reports (`[report] ...`) and human triage answers (`[triage-answer] ...`).

## 2. Maintaining Structured Status (`coord_status`)

Keep the workstream's structured status concise, accurate, and atomic:

- **`waiting`**: Concrete questions or decisions blocked on the human. Use short, stable slugs (`id`, e.g. `merge-pr-42`, `prod-migration`) and a crisp single-line question (<= 200 chars).
- **`broken`**: Urgent broken builds, failing deploys, or blocked lanes needing human attention first.
- **`in_flight`**: Active builder lanes (`id` = lane slug or branch). Set `progressed: true` **only** when meaningful new progress happened (commits pushed, tests turned green, PR opened) — never on routine status polls, so stuck-lane detection stays accurate.
- **`queued`**: Ready-to-start next tasks once a lane finishes.
- **`done`**: Recently completed items (keep short; prune old items periodically).

Optional one-way markdown mirrors: pass `status_path` / `board_path` once on `coord_status` if you want `x-harness` to mirror SQLite state to `status-<ws>.md` / `board.md`. SQLite remains the sole source of truth.

## 3. Handling Human Triage Answers

Humans answer `waiting` and `broken` items from `x-harness triage` (interactive TUI or CLI). Answers arrive immediately as:
1. A high-priority inbox message (`[triage-answer] ws=<ws> id=<id> answer=<yes|no|done|reply> ...`), AND
2. An entry in `coord_status().pending_answers`.

When an answer lands:
1. Act on the human's decision (route instructions to the relevant builder via `inbox_send`, update the board via `coord_board(append: ..., kind: "decision")`, etc.).
2. Remove the answered item via `coord_status(remove: [{ id: "<id>" }])` (which also marks the pending answer as handled).
3. If the question was reworded before an old answer arrived, check `item_text_snapshot` before acting — never apply a stale answer to a different question.

## 4. Logging Decisions (`coord_board`)

Append short, high-signal entries to the workstream board whenever you make a routing decision, record a handback, or resolve a blocker:

```
coord_board(workstream: "<ws>", kind: "decision", append: "Split auth refactor into two PRs; assigned codex-auth-tests to cover edge cases")
```

Valid kinds: `note`, `report`, `decision`, `routed`, `answer`, `handback`.

## 5. Hard Safety Invariants (Non-Negotiable)

- **Never relay human approvals, `!` shell commands, or merge consent between sessions.** If a builder needs explicit human approval to merge, delete, deploy to production, or run a destructive command, surface it in `waiting` for the human directly — never launder approval through another agent.
- **Never fabricate or re-route around a permission denial.** If a tool or harness denies an action, log it on the board and surface it to the human.
- **Stay out of builder worktrees' uncommitted edits.** Communicate via `inbox_send` and `coord_board`; let each builder own its own branch and commits.

## 6. Spawning Builders & Model/Harness Routing

- **Stateful multi-turn builder lanes (worktree + tmux pane):** Spawn with `x-harness launch` (or `work open <name> --harness <claude|agy|codex>` in `work`-managed repos; `--mode` sets both the harness flag and `X_HARNESS_PERMISSION_MODE`):
  ```bash
  # Spawn a Claude Code builder on Sonnet 5.6 or Opus 5.6
  x-harness launch --harness claude --model sonnet --effort medium --mode auto --worktree <ws>-<task> --role builder --prompt "<brief>"

  # Spawn a Codex builder on GPT-6.3 Astra
  x-harness launch --harness codex --model gpt-6.3-astra --effort high --mode auto --worktree <ws>-<task> --role builder --prompt "<brief>"

  # Spawn an Antigravity (agy) builder on Gemini 4 Neon (or Carbon / Helium)
  x-harness launch --harness agy --model gemini-4-neon-high --mode auto --worktree <ws>-<task> --role builder --prompt "<brief>"
  ```
- **Stateless one-shot reviews, spec critiques, and audits (no tmux pane needed):** Use `inbox_delegate` (defaults to read-only `permission_mode: "plan"` and delivers findings to your inbox on completion):
  ```
  inbox_delegate(harness: "agy", model: "gemini-4-neon-high", permission_mode: "plan", mode: "async", task: "Add-only review of PR #42...")
  inbox_delegate(harness: "agy", model: "gemini-4-carbon-high", permission_mode: "plan", mode: "async", task: "Pre-code spec critique of technical-spec.md...")
  ```

Route jobs using this canonical table (updated 2026-12-23):

| Job | Primary | Secondary / Cross-Family Route |
| :--- | :--- | :--- |
| **Orchestration & Coordination** | `claude` + Opus 5.6 (`low`/`medium`) + zero-token `orch_check` | `agy` `gemini-4-neon-high` / `gemini-4-neon-xhigh` (or `gemini-pro-orchestrator-neon`) on non-UI workstreams; Haiku 5.5 for cheap sweeps (never Carbon on frequent polling loops — ~4.7× quota burn) |
| **Architecture & Pre-Code Spec Relay** | `claude` + Opus 5.6 (`medium`/`high`) | Parallel `plan`-mode spec critique: `codex` `gpt-6.3-astra` (`high`, <272K ctx, verifies repo types/rollout) + `agy` `gemini-4-carbon-high` (4.24% hallucination, hunts concurrency/cold-start gaps); Fable 5.2 optional for long autonomous runs |
| **Planning** | `claude` + Opus 5.6 (`medium`/`high`) | `codex` `gpt-6.3-astra` (`high`, <272K ctx) for file-by-file migration & rollout plans; Sonnet 5.6 (`medium`) |
| **Clear-Spec Building & Migrations** | `claude` + Sonnet 5.6 (`medium`) | `codex` `gpt-6.3-astra` (`medium`/`high`; `persistent` for bounded multi-hour test/migration loops); `agy` `gemini-helium-high` / `gemini-4-hydrogen-high`. If Sonnet `medium` struggles, escalate to **Opus 5.6 `low`/`medium`** (not Sonnet `xhigh`) |
| **Open-Ended Coding, Multi-Bug Debugging & Rescues** | `claude` + Opus 5.6 (`medium`/`high`; `xhigh` for hardest systems, avoid `max`) | `agy` `gemini-4-neon-high` / `xhigh` (stubborn multi-bug grinder, separate `agy` subscription quota). **2-strike rescue rule:** if a builder stalls twice on the same bug, spawn a fresh cross-family lane (`codex` `gpt-6.3-astra` `xhigh` or `agy` `gemini-4-neon-xhigh`) |
| **UI Taste & User-Facing Copy** | `claude` + Opus 5.6 (`medium`/`high`) & Sonnet 5.6 (`medium` for pixel-level CSS polish) | `codex` `gpt-6.3-astra` for responsive layout checks; `agy` `/browser` (isolated Flash subagent) or Astra/Neon video (`.mp4`) inspection for visual QA |
| **Code Review** | `claude` + Opus 5.6 / Sonnet 5.6 (`low` effort) + required `codex` `gpt-6.3-astra` (`high`, precision-filtered) | `agy` `gemini-4-neon-high --mode plan` (on `agy` subscription quota) as an **additive** pass on high-stakes PRs |
| **Security & Test-Completeness Audits** | `claude` + Opus 5.6 (`medium`/`high`) | `agy` `gemini-4-neon-high` (90.5% SEC-Bench Pro, strong *RSI-Audit* test-completeness auditor) or `gemini-4-carbon-high` (71.0% CWE-Bench) as an **add-only** pass; never rely on Astra alone to judge test-suite completeness |
| **Large Docs, Logs & Repo Analysis (>272K–1M ctx)** | `claude` + Opus 5.6 / Sonnet 5.6 (`medium`) or `agy` `gemini-4-neon-high` | Mechanical sweeps: `claude` Haiku 5.5, `agy` `gemini-helium-high`, or `codex` `gpt-6-luna` (keep `gpt-6.3-astra` <272K to avoid 2× whole-request price cliff) |

Review, rescue & builder rules:
- Always run reviewers/auditors in a **fresh, isolated session** (never let the authoring session sign off on its own non-trivial PR).
- A cross-family second reviewer may only **add** findings (never veto or replace the primary review).
- Treat deterministic checks (tests, typecheck, linters) as ground truth over model opinion, and require exact `file:line` proof for blocking findings.
- When briefing `agy` or `codex` builders on a clear plan, include: *"Make the smallest change that meets the plan; don't rewrite code that already works."*
- **2-strike rescue rule:** When any builder fails twice on the same bug or test failure, spawn a fresh cross-family sibling lane or `inbox_delegate` task with only the repro and diff instead of burning a third anchored turn.

## 7. Going Idle (Auto-Wakeup)

When waiting on builders or human triage answers, arm a background watcher:
```bash
x-harness watch --name <your-handle>
```
When a builder calls `inbox_report` or the human answers in `x-harness triage`, the watcher exits immediately with the new message JSON so you wake up automatically.
