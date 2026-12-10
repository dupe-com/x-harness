/**
 * Deterministic PR feedback router (`x-harness pr-watch`):
 * Polls GitHub PRs via `gh pr view --json ...`, diffs against SQLite `pr_watch_state`,
 * and routes NEW CI failures, changes-requested reviews, merge conflicts, approvals,
 * and merges directly to the owning builder (and workstream board) with 0 LLM tokens.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { findCoordinatorForWorkstream } from "./coord.mjs";
import { isPidAlive } from "./core.mjs";
import { coordinatorRouteKey, resolveWorkstreamKey, workstreamFamily } from "./workstream.mjs";

const FAIL_CONCLUSIONS = new Set(["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "CANCELLED", "ERROR"]);

export function normalizePrSnapshot(raw) {
  const checks = Array.isArray(raw?.statusCheckRollup) ? raw.statusCheckRollup : [];
  const failedChecks = [];
  for (const c of checks) {
    const conclusion = String(c?.conclusion || c?.state || "").toUpperCase();
    const name = String(c?.name || c?.context || "check").trim();
    if (FAIL_CONCLUSIONS.has(conclusion)) {
      failedChecks.push(name);
    }
  }

  // Latest review state per author
  const latestByAuthor = new Map();
  for (const r of Array.isArray(raw?.reviews) ? raw.reviews : []) {
    const author = String(r?.author?.login || r?.author || "").trim();
    const state = String(r?.state || "").toUpperCase();
    if (!author || !state || state === "COMMENTED") continue;
    latestByAuthor.set(author, state);
  }
  const changesRequestedBy = [...latestByAuthor.entries()]
    .filter(([, st]) => st === "CHANGES_REQUESTED")
    .map(([author]) => author)
    .sort();

  return {
    url: String(raw?.url || "").trim(),
    number: raw?.number ?? null,
    title: String(raw?.title || "").trim(),
    state: String(raw?.state || "OPEN").toUpperCase(),
    mergeable: String(raw?.mergeable || "UNKNOWN").toUpperCase(),
    review_decision: raw?.reviewDecision ? String(raw.reviewDecision).toUpperCase() : null,
    failed_checks: [...new Set(failedChecks)].sort(),
    changes_requested_by: changesRequestedBy,
  };
}

export function diffPrSnapshot(prev, next) {
  const events = [];
  const prevFailed = new Set(prev?.failed_checks ?? []);
  const prevChanges = new Set(prev?.changes_requested_by ?? []);

  if (prev && prev.state === "OPEN" && next.state === "MERGED") {
    events.push({ kind: "pr_merged", priority: "normal", summary: `PR #${next.number ?? "?"} was merged` });
  } else if (prev && prev.state === "OPEN" && next.state === "CLOSED") {
    events.push({ kind: "pr_closed", priority: "normal", summary: `PR #${next.number ?? "?"} was closed` });
  }

  if (next.state === "OPEN") {
    if (next.mergeable === "CONFLICTING" && prev?.mergeable !== "CONFLICTING") {
      events.push({
        kind: "merge_conflict",
        priority: "urgent",
        summary: `PR #${next.number ?? "?"} has merge conflicts — rebase needed`,
      });
    }

    const newFailures = next.failed_checks.filter((name) => !prevFailed.has(name));
    if (newFailures.length > 0) {
      events.push({
        kind: "ci_failed",
        priority: "urgent",
        summary: `CI failed on PR #${next.number ?? "?"}: ${newFailures.join(", ")}`,
        checks: newFailures,
      });
    }

    const newReviewers = next.changes_requested_by.filter((a) => !prevChanges.has(a));
    if (
      newReviewers.length > 0 ||
      (next.review_decision === "CHANGES_REQUESTED" && prev?.review_decision !== "CHANGES_REQUESTED")
    ) {
      events.push({
        kind: "changes_requested",
        priority: "urgent",
        summary: `Changes requested on PR #${next.number ?? "?"}${newReviewers.length ? ` by ${newReviewers.join(", ")}` : ""}`,
        reviewers: newReviewers,
      });
    }

    if (next.review_decision === "APPROVED" && prev?.review_decision !== "APPROVED") {
      events.push({
        kind: "approved",
        priority: "normal",
        summary: `PR #${next.number ?? "?"} was approved`,
      });
    }
  }

  return events;
}

export function fetchPrSnapshot(prUrl) {
  const res = spawnSync(
    "gh",
    [
      "pr",
      "view",
      prUrl,
      "--json",
      "url,number,title,state,mergeable,reviewDecision,statusCheckRollup,reviews",
    ],
    { encoding: "utf8", timeout: 15_000 }
  );
  if (res.status !== 0) {
    throw new Error((res.stderr || `gh pr view exited with ${res.status}`).trim());
  }
  return normalizePrSnapshot(JSON.parse(res.stdout));
}

export function pollTrackedPrs(
  db,
  {
    workstream: wsInput,
    prUrl,
    targetAgent,
    fetcher = fetchPrSnapshot,
    dryRun = false,
    now = Date.now(),
  } = {}
) {
  const workstream = wsInput ? resolveWorkstreamKey(db, wsInput) : null;
  if (wsInput && !workstream) throw new Error(`Invalid workstream "${wsInput}".`);
  const targets = [];

  if (prUrl) {
    targets.push({
      pr_url: prUrl,
      agent_name: targetAgent || null,
      workstream: workstream || null,
      online: true,
    });
  } else {
    // An `_ops/<ws>` coordinator's builders may still be registered under `<project>/<ws>`.
    const family = workstream ? workstreamFamily(db, workstream) : [];
    const rows = workstream
      ? db.all(
          `SELECT name, pid, workstream, pr_url FROM agents
           WHERE pr_url IS NOT NULL AND workstream IN (${family.map(() => "?").join(", ")})
           ORDER BY last_seen_at DESC`,
          ...family
        )
      : db.all(
          "SELECT name, pid, workstream, pr_url FROM agents WHERE pr_url IS NOT NULL ORDER BY last_seen_at DESC"
        );
    const seenUrls = new Set();
    for (const r of rows) {
      const url = String(r.pr_url || "").trim();
      if (!url || seenUrls.has(url)) continue;
      seenUrls.add(url);
      targets.push({
        pr_url: url,
        agent_name: r.name,
        workstream: r.workstream || null,
        online: isPidAlive(r.pid),
      });
    }
  }

  const results = [];

  for (const t of targets) {
    let next;
    try {
      next = fetcher(t.pr_url);
    } catch (err) {
      results.push({
        pr_url: t.pr_url,
        agent_name: t.agent_name,
        workstream: t.workstream,
        error: err instanceof Error ? err.message : String(err),
        events: [],
      });
      continue;
    }

    const prevRow = db.get("SELECT snapshot_json FROM pr_watch_state WHERE pr_url = ?", t.pr_url);
    let prev = null;
    if (prevRow?.snapshot_json) {
      try {
        prev = JSON.parse(prevRow.snapshot_json);
      } catch {
        prev = null;
      }
    }

    const events = diffPrSnapshot(prev, next);
    const routedTo = [];

    if (!dryRun) {
      db.transaction(() => {
        db.run(
          `INSERT INTO pr_watch_state (pr_url, agent_name, workstream, snapshot_json, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(pr_url) DO UPDATE SET
             agent_name = excluded.agent_name,
             workstream = excluded.workstream,
             snapshot_json = excluded.snapshot_json,
             updated_at = excluded.updated_at`,
          t.pr_url,
          t.agent_name,
          t.workstream,
          JSON.stringify(next),
          now
        );

        if (events.length > 0) {
          const priority = events.some((e) => e.priority === "urgent") ? "urgent" : "normal";
          const summaryLines = events.map((e) => `- ${e.summary}`).join("\n");
          const body = `[pr-watch] ${next.url || t.pr_url}${next.title ? ` (${next.title})` : ""}\n${summaryLines}`;

          if (t.agent_name) {
            const threadId = `pr-${next.number ?? randomBytes(3).toString("hex")}`;
            db.run(
              `INSERT INTO messages (thread_id, from_name, from_harness, to_name, subject, body, priority, created_at)
               VALUES (?, 'pr-watch', 'pr-watch', ?, ?, ?, ?, ?)`,
              threadId,
              t.agent_name,
              `PR feedback: ${events.map((e) => e.kind).join(", ")}`,
              body,
              priority,
              now
            );
            routedTo.push(t.agent_name);
          }

          // Also notify workstream coordinator on merge/approval or if no builder is assigned
          if (t.workstream) {
            const coord = findCoordinatorForWorkstream(db, t.workstream);
            const notifyCoord =
              coord?.name &&
              coord.name !== t.agent_name &&
              (!t.agent_name || events.some((e) => e.kind === "pr_merged" || e.kind === "approved"));
            if (notifyCoord) {
              const threadId = `pr-coord-${next.number ?? randomBytes(3).toString("hex")}`;
              db.run(
                `INSERT INTO messages (thread_id, from_name, from_harness, to_name, subject, body, priority, created_at)
                 VALUES (?, 'pr-watch', 'pr-watch', ?, ?, ?, ?, ?)`,
                threadId,
                coord.name,
                `PR update (${t.workstream}): ${events.map((e) => e.kind).join(", ")}`,
                body,
                priority,
                now
              );
              routedTo.push(coord.name);
            }

            db.run(
              `INSERT INTO board_events (workstream, actor, kind, body, created_at)
               VALUES (?, 'pr-watch', 'routed', ?, ?)`,
              coordinatorRouteKey(db, t.workstream),
              `${next.url || t.pr_url}: ${events.map((e) => e.summary).join("; ")}`,
              now
            );
          }
        }
      });
    }

    results.push({
      pr_url: t.pr_url,
      agent_name: t.agent_name,
      workstream: t.workstream,
      events,
      routed_to: routedTo,
    });
  }

  return {
    checked: targets.length,
    events_count: results.reduce((acc, r) => acc + r.events.length, 0),
    results,
  };
}
