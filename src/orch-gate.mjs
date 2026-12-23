/**
 * Layer 3: Deterministic zero-token Orchestrator gate, transactional rate caps,
 * offer-once / retry-once deduplication, and <=40-line cross-workstream digest.
 *
 * Designed so scheduled checks (cron / watch / hook) execute with 0 LLM tokens
 * and only wake an Orchestrator session when `candidates.length > 0`.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  findCoordinatorForWorkstream,
  getWorkstreamStatus,
  listAllWorkstreams,
  ownerLabel,
} from "./coord.mjs";
import { resolveTimezone } from "./triage.mjs";
import { coordinatorRouteKey, resolveWorkstreamKey, workstreamFamily } from "./workstream.mjs";

export const PUSH_AFTER_MS = 30 * 60_000;
export const STUCK_AFTER_MS = 60 * 60_000;
export const RETRY_AFTER_MS = 60 * 60_000;
export const DEFAULT_STALE_AFTER_MS = 90 * 60_000;
export const OFFER_TRIES = 2;
export const LANES_PER_WS = 10;
export const LANES_PER_DAY = Infinity;
export const DIGEST_MAX_LINES = 40;
const OFFER_PRUNE_MS = 7 * 24 * 3600_000;

export const VALID_ORCH_RECORD_KINDS = [
  "lane",
  "nudge",
  "restart",
  "priority",
  "push",
  "denied",
  "note",
];

function wallUtc(ms, timeZone = resolveTimezone()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    })
      .formatToParts(ms)
      .map((p) => [p.type, p.value])
  );
  return Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(parts.hour) % 24,
    Number(parts.minute)
  );
}

export function dayKey(ms = Date.now(), timeZone = resolveTimezone()) {
  return new Date(wallUtc(ms, timeZone)).toISOString().slice(0, 10);
}

export function formatWallTime(ms, timeZone = resolveTimezone()) {
  const d = new Date(wallUtc(ms, timeZone));
  const h = d.getUTCHours();
  return `${h % 12 || 12}:${String(d.getUTCMinutes()).padStart(2, "0")}${h < 12 ? "am" : "pm"}`;
}

export function formatWhen(ms, now = Date.now(), timeZone = resolveTimezone()) {
  return dayKey(ms, timeZone) === dayKey(now, timeZone)
    ? formatWallTime(ms, timeZone)
    : `${dayKey(ms, timeZone).slice(5)} ${formatWallTime(ms, timeZone)}`;
}

function getMeta(db, key) {
  return db.get("SELECT value FROM orch_meta WHERE key = ?", key)?.value ?? null;
}

function setMeta(db, key, value, now) {
  db.run(
    `INSERT INTO orch_meta (key, value, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    key,
    String(value),
    now
  );
}

export function lanesToday(db, now = Date.now(), timeZone = resolveTimezone()) {
  const today = dayKey(now, timeZone);
  return Number(
    db.get("SELECT COUNT(*) AS c FROM orch_actions WHERE day_key = ? AND kind = 'lane'", today)?.c ?? 0
  );
}

export function lanesRunning(db, workstream, status) {
  const since = status?.updated_at ?? 0;
  const asked = Number(
    db.get(
      "SELECT COUNT(*) AS c FROM orch_actions WHERE workstream = ? AND kind = 'lane' AND created_at > ?",
      workstream,
      since
    )?.c ?? 0
  );
  return (status?.sections?.in_flight?.length ?? 0) + asked;
}

export function restartedToday(db, workstream, now = Date.now(), timeZone = resolveTimezone()) {
  const today = dayKey(now, timeZone);
  return Boolean(
    db.get(
      "SELECT 1 AS ok FROM orch_actions WHERE day_key = ? AND workstream = ? AND kind = 'restart' LIMIT 1",
      today,
      workstream
    )
  );
}

function openWorkCount(status) {
  if (!status?.counts) return 0;
  return (
    (status.counts.waiting || 0) +
    (status.counts.broken || 0) +
    (status.counts.in_flight || 0) +
    (status.counts.queued || 0)
  );
}

export function buildWakeText(candidates, now = Date.now(), timeZone = resolveTimezone()) {
  if (!candidates.length) return null;
  return [
    `[orchestrator] Check at ${formatWallTime(now, timeZone)} found ${candidates.length} thing${candidates.length === 1 ? "" : "s"} to act on:`,
    ...candidates.map((c) => `- ${c.line}`),
    "For each: call orch_record BEFORE acting (especially kind='lane' or 'restart' so rate caps apply; include ids for 'push' and 'nudge'). Then message the workstream coordinator via inbox_send or alert the human. If any tool call is denied, record kind='denied' and halt — never relay approvals or delegate around a denial.",
  ].join("\n");
}

export function runOrchCheck(
  db,
  {
    now = Date.now(),
    staleAfterMs = DEFAULT_STALE_AFTER_MS,
    timeZone = resolveTimezone(),
    dryRun = false,
    lanesPerWs = LANES_PER_WS,
    lanesPerDay = LANES_PER_DAY,
  } = {}
) {
  const today = dayKey(now, timeZone);
  const lastCheckAt = Number(getMeta(db, "last_check_at") || 0);
  const fresh = lastCheckAt > 0 && now - lastCheckAt <= staleAfterMs;

  const candidates = [];
  const dropped = [];
  const cappedLogged = [];
  const retryKeys = new Set();

  // Read existing offers
  const existingOffers = db.all("SELECT * FROM orch_offers");
  const offerMap = new Map(existingOffers.map((o) => [o.offer_key, o]));

  // Unresolved offers older than RETRY_AFTER_MS: allow one retry, or drop after OFFER_TRIES
  const toResolveDropped = [];
  for (const o of existingOffers) {
    if (o.resolved_at !== null && o.resolved_at !== undefined) continue;
    if (now - o.last_offered_at < RETRY_AFTER_MS) continue;
    if (o.tries < OFFER_TRIES) {
      retryKeys.add(o.offer_key);
    } else {
      toResolveDropped.push(o);
    }
  }

  const canOffer = (key) => {
    const existing = offerMap.get(key);
    if (!existing) return true;
    if (existing.resolved_at !== null && existing.resolved_at !== undefined) return false;
    return retryKeys.has(key);
  };

  const streams = listAllWorkstreams(db);
  const wsSummary = [];
  const pendingCappedActions = [];
  const liveUpdates = [];

  for (const s of streams) {
    const ws = s.name;
    const status = getWorkstreamStatus(db, ws);
    const coord = findCoordinatorForWorkstream(db, ws);
    const coordRow = coord?.name ? db.get("SELECT state FROM agents WHERE name = ?", coord.name) : null;
    const coordLive = Boolean(coord?.online);
    const coordState = coordRow?.state || "idle";
    const wasLive = getMeta(db, `ws_live:${ws}`) === "1";

    liveUpdates.push([ws, coordLive ? "1" : "0"]);

    // 1. Safety-net push: waiting/broken items open >= 30m with no pushed_at
    const asks = [...status.sections.broken, ...status.sections.waiting];
    for (const a of asks) {
      if (a.pushed_at) continue;
      if (now - a.since_at < PUSH_AFTER_MS) continue;
      const key = `push:${ws}:${a.id}`;
      if (canOffer(key)) {
        candidates.push({
          key,
          kind: "push",
          workstream: ws,
          ids: [a.id],
          line: `push ${ws}:${a.id} "${a.text}" (open since ${formatWhen(a.since_at, now, timeZone)}, no alert recorded)`,
        });
      }
    }

    if (coordLive) {
      // 2. Stuck in-flight lane nudge: no progress for >= 60m
      for (const lane of status.sections.in_flight) {
        const prog = lane.progress_at ?? lane.since_at;
        if (now - prog >= STUCK_AFTER_MS) {
          const key = `nudge:${ws}:${lane.id}:${prog}`;
          if (canOffer(key)) {
            candidates.push({
              key,
              kind: "nudge",
              workstream: ws,
              ids: [lane.id],
              line: `nudge ${ws} (${coord.name}): lane [${lane.id}] "${lane.text}" has shown no progress since ${formatWhen(prog, now, timeZone)}`,
            });
          }
        }
      }

      // 3. Queued lane start when coordinator is idle and under rate caps
      const nextQueued = status.sections.queued[0];
      if (nextQueued && coordState === "idle") {
        const key = `lane:${ws}:${nextQueued.id}`;
        const running = lanesRunning(db, ws, status);
        const dayCount = lanesToday(db, now, timeZone);
        const hasDayCap = Number.isFinite(lanesPerDay);
        if (running >= lanesPerWs || (hasDayCap && dayCount >= lanesPerDay)) {
          const capKey = `capped:${key}`;
          if (!offerMap.has(capKey)) {
            const why =
              running >= lanesPerWs
                ? `${running}/${lanesPerWs} lanes running`
                : `${dayCount}/${lanesPerDay} lanes today`;
            pendingCappedActions.push({
              capKey,
              workstream: ws,
              text: `left queued: [${nextQueued.id}] "${nextQueued.text}" (${why})`,
            });
          }
        } else if (canOffer(key)) {
          const dayNote = hasDayCap ? `, ${dayCount}/${lanesPerDay} today` : "";
          candidates.push({
            key,
            kind: "lane",
            workstream: ws,
            ids: [nextQueued.id],
            line: `lane ${ws} (${coord.name}): start queued [${nextQueued.id}] "${nextQueued.text}" (${running}/${lanesPerWs} running${dayNote})`,
          });
        }
      }
    } else {
      // 4. Dead-coordinator restart: live at last check (within staleAfterMs), gone now, open work > 0, <= 1/day
      // A project key that reports to an `_ops/<ws>` coordinator is restarted once, under `_ops/<ws>`.
      const restartKey = `restart:${ws}:${today}`;
      const open = workstreamFamily(db, ws).reduce(
        (n, k) => n + (k === ws ? openWorkCount(status) : openWorkCount(getWorkstreamStatus(db, k))),
        0
      );
      if (
        coordinatorRouteKey(db, ws) === ws &&
        ((wasLive && fresh) || retryKeys.has(restartKey)) &&
        open > 0 &&
        !restartedToday(db, ws, now, timeZone) &&
        canOffer(restartKey)
      ) {
        candidates.push({
          key: restartKey,
          kind: "restart",
          workstream: ws,
          ids: [ws],
          line: `restart ${ws}: coordinator (${coord?.name || "unassigned"}) went offline with ${open} open items`,
        });
      }
    }

    wsSummary.push({
      workstream: ws,
      coordinator: coord?.name ?? null,
      coordinator_online: coordLive,
      coordinator_state: coordLive ? coordState : "offline",
      counts: status.counts,
    });
  }

  if (!dryRun) {
    db.transaction(() => {
      // Mark dropped retries as resolved + log note
      for (const o of toResolveDropped) {
        db.run("UPDATE orch_offers SET resolved_at = ? WHERE offer_key = ?", now, o.offer_key);
        const noteText = `offered ${o.tries} times and never recorded, dropped: ${o.offer_key}`;
        db.run(
          `INSERT INTO orch_actions (day_key, kind, workstream, text, created_at)
           VALUES (?, 'note', ?, ?, ?)`,
          today,
          o.workstream,
          noteText,
          now
        );
        dropped.push({ offer_key: o.offer_key, workstream: o.workstream, tries: o.tries });
      }

      // A retry whose underlying reason resolved itself is settled cleanly
      for (const rk of retryKeys) {
        if (!candidates.some((c) => c.key === rk)) {
          db.run("UPDATE orch_offers SET resolved_at = ? WHERE offer_key = ?", now, rk);
        }
      }

      // Record newly offered / retried candidates
      for (const c of candidates) {
        const prev = offerMap.get(c.key);
        if (prev) {
          db.run(
            "UPDATE orch_offers SET tries = tries + 1, last_offered_at = ?, resolved_at = NULL WHERE offer_key = ?",
            now,
            c.key
          );
        } else {
          db.run(
            `INSERT INTO orch_offers (offer_key, workstream, kind, tries, first_offered_at, last_offered_at, resolved_at)
             VALUES (?, ?, ?, 1, ?, ?, NULL)`,
            c.key,
            c.workstream,
            c.kind,
            now,
            now
          );
        }
      }

      // Record capped digest notes once per queued item
      for (const cap of pendingCappedActions) {
        db.run(
          `INSERT OR IGNORE INTO orch_offers (offer_key, workstream, kind, tries, first_offered_at, last_offered_at, resolved_at)
           VALUES (?, ?, 'capped', 1, ?, ?, ?)`,
          cap.capKey,
          cap.workstream,
          now,
          now,
          now
        );
        db.run(
          `INSERT INTO orch_actions (day_key, kind, workstream, text, created_at)
           VALUES (?, 'capped', ?, ?, ?)`,
          today,
          cap.workstream,
          cap.text,
          now
        );
        cappedLogged.push({ workstream: cap.workstream, text: cap.text });
      }

      for (const [ws, val] of liveUpdates) {
        setMeta(db, `ws_live:${ws}`, val, now);
      }
      setMeta(db, "last_check_at", now, now);

      // Prune old resolved offers
      db.run("DELETE FROM orch_offers WHERE resolved_at IS NOT NULL AND resolved_at < ?", now - OFFER_PRUNE_MS);
    });
  }

  return {
    should_wake: candidates.length > 0,
    checked_at: now,
    checked_iso: new Date(now).toISOString(),
    day_key: today,
    lanes_today: lanesToday(db, now, timeZone),
    lanes_per_day_limit: Number.isFinite(lanesPerDay) ? lanesPerDay : null,
    lanes_per_ws_limit: lanesPerWs,
    candidates,
    dropped,
    capped_logged: cappedLogged,
    workstreams: wsSummary,
    wake_text: buildWakeText(candidates, now, timeZone),
  };
}

export function recordOrchAction(
  db,
  {
    kind,
    workstream,
    text,
    ids = [],
    now = Date.now(),
    timeZone = resolveTimezone(),
    lanesPerWs = LANES_PER_WS,
    lanesPerDay = LANES_PER_DAY,
  } = {}
) {
  const cleanKind = String(kind ?? "").trim();
  if (!VALID_ORCH_RECORD_KINDS.includes(cleanKind)) {
    return {
      ok: false,
      is_error: true,
      message: `kind must be one of: ${VALID_ORCH_RECORD_KINDS.join(", ")}.`,
    };
  }
  let ws;
  try {
    ws = resolveWorkstreamKey(db, workstream);
  } catch (err) {
    return { ok: false, is_error: true, message: String(err?.message || err) };
  }
  if (!ws) {
    return { ok: false, is_error: true, message: "workstream is required." };
  }
  const cleanText = String(text ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanText) {
    return { ok: false, is_error: true, message: "text (one line describing what was done) is required." };
  }
  if (cleanText.length > 200) {
    return {
      ok: false,
      is_error: true,
      message: `text is ${cleanText.length} characters; keep it to <= 200.`,
    };
  }

  const cleanIds = Array.isArray(ids)
    ? ids.map((i) => String(i ?? "").trim()).filter(Boolean)
    : [];
  if (cleanKind === "nudge" && cleanIds.length === 0) {
    return { ok: false, is_error: true, message: "ids: the lane ids you nudged about are required." };
  }
  if (cleanKind === "push" && cleanIds.length === 0) {
    return { ok: false, is_error: true, message: "ids: the waiting/broken item ids you pushed are required." };
  }

  const today = dayKey(now, timeZone);

  return db.transaction(() => {
    const status = getWorkstreamStatus(db, ws);

    // Enforce hard rate caps BEFORE returning ok
    if (cleanKind === "lane") {
      const running = lanesRunning(db, ws, status);
      const dayCount = lanesToday(db, now, timeZone);
      const hasDayCap = Number.isFinite(lanesPerDay);
      if (running >= lanesPerWs || (hasDayCap && dayCount >= lanesPerDay)) {
        const why =
          running >= lanesPerWs
            ? `${ws} already has ${running}/${lanesPerWs} lanes running`
            : `${dayCount}/${lanesPerDay} lanes started today`;
        db.run(
          `INSERT INTO orch_actions (day_key, kind, workstream, text, created_at)
           VALUES (?, 'capped', ?, ?, ?)`,
          today,
          ws,
          `left queued: ${cleanText} (${why})`,
          now
        );
        // Clear unresolved lane offers for this ws so it can be re-offered once room opens
        db.run(
          "DELETE FROM orch_offers WHERE workstream = ? AND kind = 'lane' AND resolved_at IS NULL",
          ws
        );
        return {
          ok: false,
          is_error: true,
          capped: true,
          message: `Over the limit (${why}). Do NOT start a lane; it stays queued.`,
        };
      }
    }

    if (cleanKind === "restart" && restartedToday(db, ws, now, timeZone)) {
      db.run(
        `INSERT INTO orch_actions (day_key, kind, workstream, text, created_at)
         VALUES (?, 'capped', ?, ?, ?)`,
        today,
        ws,
        `skipped restart: ${cleanText} (already restarted today)`,
        now
      );
      return {
        ok: false,
        is_error: true,
        capped: true,
        message: `Over the limit (${ws} already restarted once today). Do NOT restart again.`,
      };
    }

    // Settle covered pending offers
    const openOffers = db.all(
      "SELECT offer_key, kind FROM orch_offers WHERE workstream = ? AND resolved_at IS NULL",
      ws
    );
    for (const o of openOffers) {
      const covered =
        cleanKind === "denied" ||
        (o.kind === cleanKind &&
          (cleanKind === "lane" ||
            cleanKind === "restart" ||
            cleanIds.some(
              (id) => o.offer_key === `push:${ws}:${id}` || o.offer_key.startsWith(`nudge:${ws}:${id}:`)
            )));
      if (covered) {
        db.run("UPDATE orch_offers SET resolved_at = ? WHERE offer_key = ?", now, o.offer_key);
      }
    }

    // Mark pushed items in workstream_items so safety-net push doesn't re-fire
    if (cleanKind === "push") {
      for (const id of cleanIds) {
        db.run(
          `UPDATE workstream_items
           SET pushed_at = COALESCE(pushed_at, ?)
           WHERE workstream = ? AND id = ? AND section IN ('waiting', 'broken')`,
          now,
          ws,
          id
        );
      }
    }

    const ins = db.run(
      `INSERT INTO orch_actions (day_key, kind, workstream, text, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      today,
      cleanKind,
      ws,
      cleanText,
      now
    );

    return {
      ok: true,
      is_error: false,
      action_id: ins.lastInsertRowid,
      kind: cleanKind,
      workstream: ws,
      text: cleanText,
      day_key: today,
      message: `Recorded: ${cleanKind} ${ws}.`,
    };
  });
}

export function renderOrchDigest(
  db,
  {
    now = Date.now(),
    timeZone = resolveTimezone(),
    markLooked = false,
    digestPath,
    owner = ownerLabel(),
  } = {}
) {
  const lastLookedAt = Number(getMeta(db, "last_looked_at") || 0);
  const streams = listAllWorkstreams(db);
  const waiting = [];
  const broken = [];
  const workingLines = [];
  const idleLines = [];
  const doneLines = [];

  for (const s of streams) {
    const status = getWorkstreamStatus(db, s.name);
    const fmtAsk = (a, tag = "") =>
      `- [${s.name}]${tag ? ` (${tag})` : ""} ${a.text} (since ${formatWhen(a.since_at, now, timeZone)}${a.pushed_at ? `, pushed ${formatWhen(a.pushed_at, now, timeZone)}` : ""})`;

    for (const a of status.sections.broken) broken.push(fmtAsk(a, "broken"));
    for (const a of status.sections.waiting) waiting.push(fmtAsk(a));
    for (const d of status.sections.done) {
      if (!lastLookedAt || d.updated_at > lastLookedAt) {
        doneLines.push(`- [${s.name}] ${d.text}`);
      }
    }

    const coord = s.owner_online ? `coord online (${s.owner_agent})` : "coord offline";
    const upd = status.updated_at ? `, updated ${formatWhen(status.updated_at, now, timeZone)}` : "";
    const wsSummary = `- ${s.emoji || "◆"} ${s.name}: ${status.counts.in_flight} in flight, ${status.counts.queued} queued, ${status.counts.waiting} waiting; ${coord}${upd}`;
    if (status.counts.in_flight > 0) {
      workingLines.push(wsSummary);
    } else if (status.counts.waiting === 0 && status.counts.broken === 0) {
      idleLines.push(wsSummary);
    }
  }

  const actions = db.all(
    `SELECT kind, workstream, text, created_at
     FROM orch_actions
     WHERE created_at > ?
     ORDER BY id DESC
     LIMIT 20`,
    lastLookedAt
  );
  const mine = actions
    .reverse()
    .map((a) => `- ${formatWhen(a.created_at, now, timeZone)} ${a.kind} ${a.workstream}: ${a.text}`);

  const cap = (items, n) =>
    items.length <= n ? items : [...items.slice(0, n - 1), `- … ${items.length - n + 1} more`];

  const needsYou = [...broken, ...waiting];
  const working = [...workingLines, ...mine];

  // Stable 4-bucket order for phone scanning: Needs you -> Done -> Working -> Idle
  const sections = [
    [`Needs you (${owner})`, needsYou, 9],
    ["Done", doneLines, 6],
    ["Working", working, 8],
    ["Idle", idleLines, 6],
  ];

  const out = ["# Orchestrator digest", `Updated: ${new Date(now).toISOString()}`];
  for (const [title, items, n] of sections) {
    out.push("", `## ${title}`, ...(items.length ? cap(items, n) : ["- none"]));
  }
  const digest = `${out.slice(0, DIGEST_MAX_LINES).join("\n")}\n`;

  if (markLooked) {
    setMeta(db, "last_looked_at", now, now);
  }
  if (digestPath) {
    try {
      mkdirSync(dirname(digestPath), { recursive: true });
      writeFileSync(digestPath, digest, "utf8");
    } catch {
      // Non-fatal mirror write
    }
  }

  return {
    updated_at: now,
    updated_iso: new Date(now).toISOString(),
    last_looked_at: lastLookedAt || null,
    counts: {
      waiting: waiting.length,
      broken: broken.length,
      actions: mine.length,
      workstreams: streams.length,
      done: doneLines.length,
    },
    digest,
  };
}
