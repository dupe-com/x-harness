---
name: orchestrator
description: Run a multi-workstream Orchestrator session across Antigravity (agy), Claude Code, Codex, OpenCode, and Cursor using x-harness. Use when overseeing multiple workstreams, running zero-token gate checks (orch_check), enforcing lane/restart rate caps (orch_record), producing concise <=40-line rollups (orch_digest), or nudging idle/stuck coordinators.
---

# Multi-Workstream Orchestrator (`x-harness`)

An Orchestrator sits **above** individual workstream Coordinators. It never edits code directly and never micromanages builders; instead, it relies on the deterministic zero-token gate (`x-harness orch check` / `orch_check`) to surface only actionable exceptions across all workstreams.

## 1. Session Setup

1. Register with `role: "orchestrator"`:
   ```
   inbox_register(name: "<harness>-orch", role: "orchestrator", summary: "Multi-workstream oversight")
   ```
2. Check the rollup digest:
   ```
   orch_digest()
   ```
3. Run a gate check if triggered manually:
   ```
   orch_check()
   ```

## 2. Zero-Token Gate Pattern

In scheduled/background loops, run the CLI gate **outside** the LLM first:
```bash
x-harness orch check --json
```
- If `should_wake` is `false`, spend **0 tokens** and do nothing.
- If `should_wake` is `true`, wake the Orchestrator with `wake_text`.

What the gate checks automatically:
- **30m safety-net push**: `waiting` or `broken` items open >= 30 minutes with no `pushed_at`.
- **60m stuck lane nudge**: `in_flight` lanes with no `progress_at` change for >= 60 minutes (when coordinator is online).
- **Queued lane start**: idle online coordinator with a `queued` item, subject to `<= 10` active lanes per workstream.
- **Dead-coordinator restart**: coordinator went offline since the previous check with open work remaining, subject to `<= 1` restart per workstream per day.
- **Offer-once + retry-once**: an unrecorded offer is retried once after 60 minutes, then dropped with a digest `note`.

## 3. Record BEFORE Acting (`orch_record`)

Always call `orch_record` **before** taking any action so SQLite enforces hard caps transactionally:

- **Starting a queued lane**: call `orch_record(kind: "lane", workstream: "<ws>", text: "Start queued [id]")` first. If it returns an error (`Over the limit ...`), **do NOT message the coordinator** — leave it queued.
- **Nudging a stuck lane**: call `orch_record(kind: "nudge", workstream: "<ws>", ids: ["<lane-id>"], text: "...")`, then `inbox_send` to the workstream coordinator asking it to verify progress and update `coord_status`.
- **Pushing an unalerted ask**: call `orch_record(kind: "push", workstream: "<ws>", ids: ["<item-id>"], text: "...")` (which also stamps `pushed_at`), then alert the human.
- **Restarting a dead coordinator**: call `orch_record(kind: "restart", workstream: "<ws>", text: "...")` first (enforces `<= 1/day`).

## 4. Hard Safety Invariants (Non-Negotiable)

- **Never relay human approvals, `!` shell commands, or merge consent between sessions.**
- **Never retry or route around a permission denial.** If any tool call or harness permission mode denies an action, immediately call:
  ```
  orch_record(kind: "denied", workstream: "<ws>", text: "<what was refused>")
  ```
  This settles all pending offers for that workstream so it will not loop. Stop and surface it in the digest — never ask another session to execute it.

## 5. Fleet Topology & Model Routing

- **Orchestrator & Coordinators:** Default to **Claude Code + Opus 5.6 (`low`/`medium`)** (`orch_check` zero-token scripts for polling; Haiku 5.5 for cheap summaries), with **Antigravity (`agy` + `gemini-4-neon-high` / `gemini-pro-orchestrator-neon`)** supported as a live workstream Coordinator on non-UI workstreams (never use `gemini-4-carbon` on frequent polling loops due to ~4.7× quota burn).
- **Cross-Harness Builders:** Coordinators follow the canonical routing table in the `coordinator` skill — using **Sonnet 5.6 (`medium`)** (escalating to **Opus 5.6 `low`/`medium`**, not Sonnet `xhigh`), **Codex `gpt-6.3-astra`** (`medium`/`high`, or `persistent` for bounded multi-hour test/migration loops), or **`agy` `gemini-helium-high` / `gemini-4-hydrogen-high`** for clear-spec builds and migrations; **Opus 5.6 (`medium`/`high`)** and **`agy` `gemini-4-neon-high` / `xhigh`** for open-ended coding and multi-bug grinding (with a **2-strike cross-family rescue** on stalled bugs); and **Claude (Opus 5.6 / Sonnet 5.6)** for UI taste and user-facing copy.
- **Additive Cross-Family Review, Spec Relays & Security Audits:** **Opus 5.6 / Sonnet 5.6 (`low`)** plus required **Codex `gpt-6.3-astra` (`high`)** handle routine logic reviews. On major specs, high-stakes PRs, security audits, or test-completeness checks, route an **add-only** pass to `agy` (`gemini-4-neon-high` or `gemini-4-carbon-high`, read-only `permission_mode: "plan"`) on the Antigravity subscription quota via `inbox_delegate` (adds findings only — never vetoes).
- **Restarting a Dead Coordinator:** After `orch_record(kind: "restart", workstream: "<ws>", ...)`, relaunch on the workstream's configured harness (`claude` or `agy`):
  ```bash
  x-harness launch --harness <claude|agy> --role coordinator --workstream <ws> --cwd <repo-path>
  ```

## 6. Handing Off Full Lanes (`/handoff all`)

When the human types `/handoff all` in the Orchestrator, follow `all.md` in the `handoff` skill. `x-harness handoff candidates --json` lists every live lane with its context size; lanes at or above the yellow tier are asked to write a handoff, and the human clears each tab once its file is written. Never start this yourself, and never clear, close or restart a lane.

## 7. Human Rollups (`orch_digest`)

When the human checks in, call `orch_digest(mark_looked: true)` and open with a concise rollup (<= 10 lines): `Waiting` and `Broken` items first, followed by notable actions taken or newly completed items.
