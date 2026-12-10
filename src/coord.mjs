/**
 * Layer 2: Coordinator structured status, append-only board events,
 * workstream session views, human triage answers, and optional markdown mirrors.
 *
 * All state lives atomically in SQLite WAL (`workstreams`, `workstream_items`,
 * `board_events`, `human_answers`). Optional `status-<ws>.md` / `board.md` files
 * are written strictly as one-way mirrors — never parsed back as source of truth.
 */

import { randomBytes } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isPidAlive, resolveRequestMessages } from "./core.mjs";
import {
  computeWaitingStatus,
  coordinatorRouteKey,
  resolveWorkstreamKey,
  workstreamBare,
  workstreamEmoji,
  workstreamExists,
  workstreamFamily,
} from "./workstream.mjs";

export const VALID_SECTIONS = ["waiting", "broken", "in_flight", "queued", "done"];
export const VALID_BOARD_KINDS = ["note", "report", "decision", "routed", "answer", "handback"];
export const VALID_ANSWERS = ["yes", "no", "done", "reply"];
export const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;
export const MAX_ITEM_TEXT = 200;
export const MAX_REPLY_TEXT = 500;
export const PICKUP_MS = 10 * 60_000;

export function ownerLabel() {
  return process.env.X_HARNESS_OWNER || process.env.AGENT_INBOX_OWNER || "human";
}

function cleanSingleLine(text, maxLen = MAX_ITEM_TEXT) {
  return String(text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

// Alert request ids tied to a board item. Builders may use the bare name (`frag:id`) or the
// key (`dupe-com/frag:id`). The bare form is cleared only while the bare name resolves to `ws`.
function requestIdsFor(db, ws, id) {
  const ids = [`triage:${ws}:${id}`, `${ws}:${id}`];
  const bare = workstreamBare(ws);
  let bareIsWs = false;
  try {
    bareIsWs = bare !== ws && !workstreamExists(db, bare) && resolveWorkstreamKey(db, bare) === ws;
  } catch {
    bareIsWs = false; // two projects share the name
  }
  // Builders that registered under a project key before the coordinator moved to _ops.
  for (const k of workstreamFamily(db, ws)) {
    if (k !== ws) ids.push(`triage:${k}:${id}`, `${k}:${id}`);
  }
  if (bareIsWs) {
    ids.push(`triage:${bare}:${id}`, `${bare}:${id}`);
  }
  return ids;
}

// Accepts `frag` or `dupe-com/frag`; a bare name resolves to its one qualified key.
function cleanWorkstream(db, ws) {
  const clean = resolveWorkstreamKey(db, ws);
  if (!clean) throw new Error("A valid workstream name is required.");
  return clean;
}

export function ensureWorkstream(db, workstream, opts = {}) {
  const ws = cleanWorkstream(db, workstream);
  const now = Date.now();
  const existing = db.get("SELECT * FROM workstreams WHERE name = ?", ws);

  if (existing) {
    const nextOwner = opts.ownerAgent !== undefined ? opts.ownerAgent : existing.owner_agent;
    const nextBoard = opts.boardPath !== undefined ? opts.boardPath : existing.board_path;
    const nextStatus = opts.statusPath !== undefined ? opts.statusPath : existing.status_path;
    const nextEmoji = opts.emoji !== undefined ? opts.emoji : existing.emoji || workstreamEmoji(ws);
    const nextRoot = opts.repoRoot !== undefined ? opts.repoRoot : existing.repo_root;
    db.run(
      `UPDATE workstreams
       SET repo_root = ?, emoji = ?, owner_agent = ?, board_path = ?, status_path = ?, updated_at = ?
       WHERE name = ?`,
      nextRoot,
      nextEmoji,
      nextOwner,
      nextBoard,
      nextStatus,
      now,
      ws
    );
  } else {
    db.run(
      `INSERT INTO workstreams (name, repo_root, pattern, emoji, owner_agent, board_path, status_path, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ws,
      opts.repoRoot || process.cwd(),
      opts.pattern || `${workstreamBare(ws)}-*`,
      opts.emoji || workstreamEmoji(ws),
      opts.ownerAgent ?? null,
      opts.boardPath ?? null,
      opts.statusPath ?? null,
      now
    );
  }

  return db.get("SELECT * FROM workstreams WHERE name = ?", ws);
}

export function findCoordinatorForWorkstream(db, workstream) {
  const named = cleanWorkstream(db, workstream);
  // `dupe-com/agy` builders whose coordinator moved to ~/Work/_ops report to `_ops/agy`.
  const ws = coordinatorRouteKey(db, named);
  const wsRow = db.get("SELECT owner_agent FROM workstreams WHERE name = ?", ws);

  // Prefer live coordinator agent row matching this workstream
  const coords = db.all(
    `SELECT * FROM agents
     WHERE role = 'coordinator' AND workstream = ?
     ORDER BY last_seen_at DESC`,
    ws
  );
  const liveCoord = coords.find((c) => isPidAlive(c.pid));
  if (liveCoord) {
    return { name: liveCoord.name, harness: liveCoord.harness, online: true, pid: liveCoord.pid, tmux_target: liveCoord.tmux_target || null };
  }

  // Fallback to explicit owner_agent on workstreams table
  if (wsRow?.owner_agent) {
    const ownerRow = db.get("SELECT * FROM agents WHERE name = ?", wsRow.owner_agent);
    if (ownerRow) {
      return {
        name: ownerRow.name,
        harness: ownerRow.harness,
        online: isPidAlive(ownerRow.pid),
        pid: ownerRow.pid,
        tmux_target: ownerRow.tmux_target || null,
      };
    }
    return { name: wsRow.owner_agent, harness: null, online: false, pid: null, tmux_target: null };
  }

  // Fallback to most recently seen offline coordinator
  if (coords[0]) {
    return {
      name: coords[0].name,
      harness: coords[0].harness,
      online: false,
      pid: coords[0].pid,
      tmux_target: coords[0].tmux_target || null,
    };
  }
  return null;
}

function matchLatestAnswer(item, answers) {
  let latest = null;
  for (const a of answers) {
    if (a.item_id !== item.id) continue;
    if (a.handled_at !== null && a.handled_at !== undefined) continue;
    if (a.created_at < item.since_at - 60_000) continue;
    // If the question was reworded after the answer was written, treat it as a new question.
    if (a.item_text_snapshot && a.item_text_snapshot !== item.text) continue;
    if (!latest || a.created_at >= latest.created_at) {
      latest = {
        id: a.id,
        answer: a.answer,
        reply_text: a.reply_text ?? null,
        created_at: a.created_at,
        created_iso: new Date(a.created_at).toISOString(),
      };
    }
  }
  return latest;
}

export function getWorkstreamStatus(db, workstream) {
  const ws = cleanWorkstream(db, workstream);
  const wsRow = db.get("SELECT * FROM workstreams WHERE name = ?", ws);
  const coord = findCoordinatorForWorkstream(db, ws);

  const rawItems = db.all(
    `SELECT * FROM workstream_items
     WHERE workstream = ?
     ORDER BY since_at ASC, id ASC`,
    ws
  );
  const pendingAnswers = db.all(
    `SELECT * FROM human_answers
     WHERE workstream = ? AND handled_at IS NULL
     ORDER BY id ASC`,
    ws
  );

  const sections = {
    waiting: [],
    broken: [],
    in_flight: [],
    queued: [],
    done: [],
  };

  for (const row of rawItems) {
    const bucket = sections[row.section];
    if (!bucket) continue;
    const item = {
      id: row.id,
      section: row.section,
      text: row.text,
      since_at: row.since_at,
      since_iso: new Date(row.since_at).toISOString(),
      progress_at: row.progress_at ?? null,
      progress_iso: row.progress_at ? new Date(row.progress_at).toISOString() : null,
      pushed_at: row.pushed_at ?? null,
      pushed_iso: row.pushed_at ? new Date(row.pushed_at).toISOString() : null,
      snoozed_until: row.snoozed_until ?? null,
      snoozed_until_iso: row.snoozed_until ? new Date(row.snoozed_until).toISOString() : null,
      updated_by: row.updated_by ?? null,
      updated_at: row.updated_at,
    };
    if (row.section === "waiting" || row.section === "broken") {
      item.pending_answer = matchLatestAnswer(row, pendingAnswers);
    }
    bucket.push(item);
  }

  return {
    workstream: ws,
    emoji: wsRow?.emoji || workstreamEmoji(ws),
    owner_agent: coord?.name ?? wsRow?.owner_agent ?? null,
    owner_online: coord?.online ?? false,
    status_path: wsRow?.status_path ?? null,
    board_path: wsRow?.board_path ?? null,
    updated_at: wsRow?.updated_at ?? null,
    updated_iso: wsRow?.updated_at ? new Date(wsRow.updated_at).toISOString() : null,
    counts: {
      waiting: sections.waiting.length,
      broken: sections.broken.length,
      in_flight: sections.in_flight.length,
      queued: sections.queued.length,
      done: sections.done.length,
      pending_answers: pendingAnswers.length,
    },
    sections,
    pending_answers: pendingAnswers.map((a) => ({
      id: a.id,
      item_id: a.item_id,
      answer: a.answer,
      reply_text: a.reply_text ?? null,
      item_text_snapshot: a.item_text_snapshot,
      created_at: a.created_at,
      created_iso: new Date(a.created_at).toISOString(),
    })),
  };
}

export function renderStatusMarkdown(status, { owner = ownerLabel() } = {}) {
  const iso = (ms) => (ms ? new Date(ms).toISOString() : "-");
  const lines = [
    `# ${status.emoji || "◆"} ${status.workstream} status`,
    `Updated: ${status.updated_iso || new Date().toISOString()}`,
    "",
    `## Waiting on ${owner}`,
  ];
  if (status.sections.waiting.length === 0) {
    lines.push("- none");
  } else {
    for (const i of status.sections.waiting) {
      lines.push(`- [${i.id}] ${i.text} · since ${iso(i.since_at)} · pushed ${iso(i.pushed_at)}`);
    }
  }

  lines.push("", "## Broken");
  if (status.sections.broken.length === 0) {
    lines.push("- none");
  } else {
    for (const i of status.sections.broken) {
      lines.push(`- [${i.id}] ${i.text} · since ${iso(i.since_at)} · pushed ${iso(i.pushed_at)}`);
    }
  }

  lines.push("", "## In flight");
  if (status.sections.in_flight.length === 0) {
    lines.push("- none");
  } else {
    for (const i of status.sections.in_flight) {
      lines.push(`- [${i.id}] ${i.text} · since ${iso(i.since_at)} · progress ${iso(i.progress_at)}`);
    }
  }

  lines.push("", "## Queued");
  if (status.sections.queued.length === 0) {
    lines.push("- none");
  } else {
    for (const i of status.sections.queued) {
      lines.push(`- [${i.id}] ${i.text} · since ${iso(i.since_at)}`);
    }
  }

  lines.push("", "## Done");
  if (status.sections.done.length === 0) {
    lines.push("- none");
  } else {
    for (const i of status.sections.done) {
      lines.push(`- [${i.id}] ${i.text} · since ${iso(i.since_at)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function updateWorkstreamStatus(
  db,
  {
    workstream,
    actor = "coordinator",
    upsert = [],
    remove = [],
    markHandledAnswers = [],
    statusPath,
    boardPath,
    repoRoot,
    ownerAgent,
    now = Date.now(),
  } = {}
) {
  const ws = cleanWorkstream(db, workstream);

  db.transaction(() => {
    ensureWorkstream(db, ws, {
      ...(statusPath !== undefined ? { statusPath } : {}),
      ...(boardPath !== undefined ? { boardPath } : {}),
      ...(repoRoot !== undefined ? { repoRoot } : {}),
      ...(ownerAgent !== undefined ? { ownerAgent } : {}),
    });

    for (const entry of upsert) {
      const id = String(entry?.id ?? "").trim();
      if (!ITEM_ID_RE.test(id)) {
        throw new Error(
          `Invalid item id "${id}". Use 1-40 chars matching [A-Za-z0-9][A-Za-z0-9._-]*.`
        );
      }
      const section = String(entry?.section ?? "").trim();
      if (!VALID_SECTIONS.includes(section)) {
        throw new Error(`Invalid section "${section}". Expected one of: ${VALID_SECTIONS.join(", ")}.`);
      }
      const text = cleanSingleLine(entry?.text, MAX_ITEM_TEXT);
      if (!text) {
        throw new Error(`Item "${id}" text cannot be empty.`);
      }

      if (entry.move_from_section && VALID_SECTIONS.includes(entry.move_from_section) && entry.move_from_section !== section) {
        db.run(
          "DELETE FROM workstream_items WHERE workstream = ? AND section = ? AND id = ?",
          ws,
          entry.move_from_section,
          id
        );
      }

      const existing = db.get(
        "SELECT * FROM workstream_items WHERE workstream = ? AND section = ? AND id = ?",
        ws,
        section,
        id
      );

      if (existing) {
        const nextProgress =
          section === "in_flight"
            ? entry.progressed
              ? now
              : existing.progress_at ?? existing.since_at
            : existing.progress_at;
        const nextPushed = entry.pushed ? now : existing.pushed_at;
        // If text changed on a waiting/broken item, clear snooze so human sees the updated question.
        const nextSnoozed = existing.text !== text ? null : existing.snoozed_until;
        db.run(
          `UPDATE workstream_items
           SET text = ?, progress_at = ?, pushed_at = ?, snoozed_until = ?, updated_by = ?, updated_at = ?
           WHERE workstream = ? AND section = ? AND id = ?`,
          text,
          nextProgress,
          nextPushed,
          nextSnoozed,
          actor,
          now,
          ws,
          section,
          id
        );
      } else {
        const progressAt = section === "in_flight" ? now : null;
        const pushedAt = entry.pushed ? now : null;
        db.run(
          `INSERT INTO workstream_items
             (workstream, id, section, text, since_at, progress_at, pushed_at, snoozed_until, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          ws,
          id,
          section,
          text,
          now,
          progressAt,
          pushedAt,
          actor,
          now
        );
      }
    }

    for (const rem of remove) {
      const id = typeof rem === "string" ? rem.trim() : String(rem?.id ?? "").trim();
      if (!id) continue;
      const section = typeof rem === "object" && rem?.section ? String(rem.section).trim() : null;
      if (section) {
        db.run(
          "DELETE FROM workstream_items WHERE workstream = ? AND section = ? AND id = ?",
          ws,
          section,
          id
        );
      } else {
        db.run("DELETE FROM workstream_items WHERE workstream = ? AND id = ?", ws, id);
      }
      // Removing a waiting/broken item implies any pending human answers and stale alerts for it were handled.
      if (!section || section === "waiting" || section === "broken") {
        db.run(
          "UPDATE human_answers SET handled_at = ? WHERE workstream = ? AND item_id = ? AND handled_at IS NULL",
          now,
          ws,
          id
        );
        resolveRequestMessages(db, requestIdsFor(db, ws, id), { resolvedAt: now });
      }
    }

    for (const ref of markHandledAnswers) {
      if (typeof ref === "number" || /^\d+$/.test(String(ref))) {
        db.run(
          "UPDATE human_answers SET handled_at = ? WHERE workstream = ? AND id = ? AND handled_at IS NULL",
          now,
          ws,
          Number(ref)
        );
      } else if (typeof ref === "string" && ref.trim()) {
        db.run(
          "UPDATE human_answers SET handled_at = ? WHERE workstream = ? AND item_id = ? AND handled_at IS NULL",
          now,
          ws,
          ref.trim()
        );
      }
    }

    db.run("UPDATE workstreams SET updated_at = ? WHERE name = ?", now, ws);
  });

  const status = getWorkstreamStatus(db, ws);

  // Write one-way markdown mirror if configured
  if (status.status_path) {
    try {
      mkdirSync(dirname(status.status_path), { recursive: true });
      writeFileSync(status.status_path, renderStatusMarkdown(status), "utf8");
    } catch {
      // Mirror write failure is non-fatal; SQLite remains the source of truth
    }
  }

  return status;
}

export function appendBoardEvent(db, { workstream, actor = "coordinator", kind = "note", body, now = Date.now() } = {}) {
  const ws = cleanWorkstream(db, workstream);
  const cleanKind = VALID_BOARD_KINDS.includes(kind) ? kind : null;
  if (!cleanKind) {
    throw new Error(`Invalid board event kind "${kind}". Expected one of: ${VALID_BOARD_KINDS.join(", ")}.`);
  }
  const cleanBody = String(body ?? "").trim();
  if (!cleanBody) throw new Error("Board event body cannot be empty.");

  let insertedId = 0;
  db.transaction(() => {
    ensureWorkstream(db, ws);
    const res = db.run(
      `INSERT INTO board_events (workstream, actor, kind, body, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      ws,
      actor,
      cleanKind,
      cleanBody,
      now
    );
    insertedId = res.lastInsertRowid;
    db.run("UPDATE workstreams SET updated_at = ? WHERE name = ?", now, ws);
  });

  const wsRow = db.get("SELECT board_path FROM workstreams WHERE name = ?", ws);
  if (wsRow?.board_path) {
    try {
      mkdirSync(dirname(wsRow.board_path), { recursive: true });
      const line = `- ${new Date(now).toISOString()} [${cleanKind}] ${actor}: ${cleanBody.replace(/\s+/g, " ")}\n`;
      appendFileSync(wsRow.board_path, line, "utf8");
    } catch {
      // Non-fatal mirror write
    }
  }

  return {
    id: insertedId,
    workstream: ws,
    actor,
    kind: cleanKind,
    body: cleanBody,
    created_at: now,
    created_iso: new Date(now).toISOString(),
  };
}

export function listBoardEvents(db, { workstream, kind, limit = 50 } = {}) {
  const capped = Math.max(1, Math.min(Number(limit) || 50, 200));
  const clauses = [];
  const params = [];
  if (workstream) {
    clauses.push("workstream = ?");
    params.push(cleanWorkstream(db, workstream));
  }
  if (kind) {
    clauses.push("kind = ?");
    params.push(String(kind));
  }
  params.push(capped);

  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  // Fetch newest `capped` rows, then return in chronological order
  const rows = db
    .all(
      `SELECT id, workstream, actor, kind, body, created_at
       FROM board_events
       ${where}
       ORDER BY id DESC
       LIMIT ?`,
      ...params
    )
    .reverse();

  return rows.map((r) => ({
    ...r,
    created_iso: new Date(r.created_at).toISOString(),
  }));
}

export function listWorkstreamSessions(
  db,
  { workstream, viewerName, includeOffline = false, now = Date.now() } = {}
) {
  const ws = workstream ? cleanWorkstream(db, workstream) : null;
  // An `_ops/<ws>` coordinator also sees the `<project>/<ws>` builders that report to it.
  const family = ws ? workstreamFamily(db, ws) : [];
  const rows = ws
    ? db.all(
        `SELECT * FROM agents WHERE workstream IN (${family.map(() => "?").join(", ")}) ORDER BY last_seen_at DESC`,
        ...family
      )
    : db.all("SELECT * FROM agents ORDER BY last_seen_at DESC");

  const coord = ws ? findCoordinatorForWorkstream(db, ws) : null;
  const effectiveViewer = viewerName || coord?.name || null;

  const sessions = [];
  for (const r of rows) {
    const online = isPidAlive(r.pid);
    if (!includeOffline && !online) continue;

    const unread =
      Number(
        db.get("SELECT COUNT(*) AS c FROM messages WHERE to_name = ? AND read_at IS NULL", r.name)?.c ?? 0
      ) +
      Number(
        db.get(
          `SELECT COUNT(*) AS c FROM messages m
           WHERE m.to_name = '*'
             AND m.from_name != ?
             AND m.created_at >= COALESCE((SELECT registered_at FROM agents WHERE name = ?), 0)
             AND NOT EXISTS (
               SELECT 1 FROM broadcast_reads br
               WHERE br.message_id = m.id AND br.agent_name = ?
             )`,
          r.name,
          r.name,
          r.name
        )?.c ?? 0
      );

    const item = {
      name: r.name,
      online,
      pid: r.pid,
      harness: r.harness,
      role: r.role || "solo",
      workstream: r.workstream || null,
      workstream_emoji: r.workstream ? workstreamEmoji(r.workstream) : null,
      branch: r.branch || null,
      cwd: r.cwd,
      summary: r.summary || null,
      state: r.state || "idle",
      state_note: r.state_note || null,
      pr_url: r.pr_url || null,
      tmux_target: r.tmux_target || null,
      permission_mode: r.permission_mode || null,
      live_permission_mode: r.live_permission_mode || null,
      unread_count: unread,
      last_seen_at: r.last_seen_at,
      last_seen_iso: new Date(r.last_seen_at).toISOString(),
    };

    if (effectiveViewer && r.name !== effectiveViewer) {
      item.waiting = computeWaitingStatus(db, effectiveViewer, r.name, r.last_seen_at, item.state, now);
    }

    sessions.push(item);
  }

  return {
    workstream: ws,
    emoji: ws ? workstreamEmoji(ws) : null,
    viewer: effectiveViewer,
    count: sessions.length,
    sessions,
  };
}

export function listAllWorkstreams(db) {
  const wsRows = db.all("SELECT * FROM workstreams ORDER BY name ASC");
  const itemWs = db.all("SELECT DISTINCT workstream FROM workstream_items");
  const agentWs = db.all("SELECT DISTINCT workstream FROM agents WHERE workstream IS NOT NULL");

  const names = new Set([
    ...wsRows.map((w) => w.name),
    ...itemWs.map((r) => r.workstream),
    ...agentWs.map((r) => r.workstream),
  ]);

  const byName = new Map(wsRows.map((w) => [w.name, w]));
  return [...names]
    .filter(Boolean)
    .sort()
    .map((name) => {
      const row = byName.get(name);
      const coord = findCoordinatorForWorkstream(db, name);
      const counts = db.all(
        "SELECT section, COUNT(*) AS c FROM workstream_items WHERE workstream = ? GROUP BY section",
        name
      );
      const cMap = Object.fromEntries(counts.map((r) => [r.section, Number(r.c)]));
      return {
        name,
        emoji: row?.emoji || workstreamEmoji(name),
        owner_agent: coord?.name ?? row?.owner_agent ?? null,
        owner_online: coord?.online ?? false,
        tmux_target: coord?.tmux_target ?? null,
        status_path: row?.status_path ?? null,
        board_path: row?.board_path ?? null,
        updated_at: row?.updated_at ?? null,
        waiting: (cMap.waiting || 0) + (cMap.broken || 0),
        counts: {
          waiting: cMap.waiting || 0,
          broken: cMap.broken || 0,
          in_flight: cMap.in_flight || 0,
          queued: cMap.queued || 0,
          done: cMap.done || 0,
        },
      };
    });
}

export function submitHumanAnswer(
  db,
  {
    workstream,
    itemId,
    answer,
    replyText,
    by = "triage",
    notifyCoordinator = true,
    now = Date.now(),
  } = {}
) {
  const ws = cleanWorkstream(db, workstream);
  const id = String(itemId ?? "").trim();
  if (!ITEM_ID_RE.test(id)) {
    throw new Error(`Invalid item id "${id}".`);
  }
  const ans = String(answer ?? "").trim().toLowerCase();
  if (!VALID_ANSWERS.includes(ans)) {
    throw new Error(`Invalid answer "${answer}". Expected one of: ${VALID_ANSWERS.join(", ")}.`);
  }
  const cleanReply = ans === "reply" ? cleanSingleLine(replyText, MAX_REPLY_TEXT) : null;
  if (ans === "reply" && !cleanReply) {
    throw new Error("Reply text cannot be empty when answer is 'reply'.");
  }

  const item = db.get(
    `SELECT * FROM workstream_items
     WHERE workstream = ? AND id = ? AND section IN ('waiting', 'broken')
     ORDER BY CASE section WHEN 'broken' THEN 0 ELSE 1 END
     LIMIT 1`,
    ws,
    id
  );
  if (!item) {
    throw new Error(`No open waiting/broken item [${id}] found in workstream "${ws}".`);
  }

  // Check repeat guard (same answer within PICKUP_MS to the same wording)
  const prevAnswers = db.all(
    `SELECT * FROM human_answers
     WHERE workstream = ? AND item_id = ? AND handled_at IS NULL
     ORDER BY id DESC LIMIT 5`,
    ws,
    id
  );
  const latest = matchLatestAnswer(item, prevAnswers);
  if (
    latest &&
    latest.answer === ans &&
    (ans !== "reply" || latest.reply_text === cleanReply) &&
    now - latest.created_at < PICKUP_MS
  ) {
    return {
      skipped: true,
      reason: "repeat",
      workstream: ws,
      item_id: id,
      answer: ans,
      reply_text: cleanReply,
      previous_answer_id: latest.id,
    };
  }

  let answerId = 0;
  let notified = null;
  const coord = notifyCoordinator ? findCoordinatorForWorkstream(db, ws) : null;

  db.transaction(() => {
    ensureWorkstream(db, ws);
    const ins = db.run(
      `INSERT INTO human_answers (workstream, item_id, item_text_snapshot, answer, reply_text, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      ws,
      id,
      item.text,
      ans,
      cleanReply,
      now
    );
    answerId = ins.lastInsertRowid;

    // Unsnooze if it was snoozed
    db.run(
      "UPDATE workstream_items SET snoozed_until = NULL WHERE workstream = ? AND id = ? AND section = ?",
      ws,
      id,
      item.section
    );

    const summaryBody =
      ans === "reply"
        ? `[${id}] human replied: "${cleanReply}" (re: ${item.text})`
        : `[${id}] human answered: ${ans} (re: ${item.text})`;

    db.run(
      `INSERT INTO board_events (workstream, actor, kind, body, created_at)
       VALUES (?, ?, 'answer', ?, ?)`,
      ws,
      by,
      summaryBody,
      now
    );

    // Clear any stale unread alerts tied to this question before sending the human's answer.
    resolveRequestMessages(db, requestIdsFor(db, ws, id), { resolvedAt: now });

    if (coord?.name) {
      const threadId = `triage-${ws}-${id}-${randomBytes(2).toString("hex")}`;
      const msg = db.run(
        `INSERT INTO messages (thread_id, from_name, from_harness, to_name, subject, body, priority, created_at)
         VALUES (?, ?, 'triage', ?, ?, ?, 'urgent', ?)`,
        threadId,
        by,
        coord.name,
        `Triage answer: [${id}] ${ans}`,
        `[triage-answer] ws=${ws} id=${id} answer=${ans}${cleanReply ? ` reply="${cleanReply}"` : ""}\nQuestion: ${item.text}\nAfter acting, remove [${id}] from ${item.section} via coord_status.`,
        now
      );
      notified = {
        coordinator: coord.name,
        online: coord.online,
        message_id: msg.lastInsertRowid,
        thread_id: threadId,
      };
    }
  });

  return {
    skipped: false,
    answer_id: answerId,
    workstream: ws,
    item_id: id,
    section: item.section,
    answer: ans,
    reply_text: cleanReply,
    notified,
  };
}

export function snoozeWorkstreamItem(db, { workstream, itemId, until = null } = {}) {
  const ws = cleanWorkstream(db, workstream);
  const id = String(itemId ?? "").trim();
  const res = db.run(
    `UPDATE workstream_items
     SET snoozed_until = ?
     WHERE workstream = ? AND id = ? AND section IN ('waiting', 'broken')`,
    until,
    ws,
    id
  );
  return {
    workstream: ws,
    item_id: id,
    snoozed_until: until,
    snoozed_until_iso: until ? new Date(until).toISOString() : null,
    updated: res.changes > 0,
  };
}
