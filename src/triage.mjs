/**
 * Human Triage Inbox (`x-harness triage`):
 * Shows every `broken` and `waiting` item across all workstreams in SQLite WAL,
 * oldest first, and lets the human answer (`y`, `n`, `d`, `r`), snooze (`s`),
 * or jump to the coordinator's tmux tab (`o`) with sub-second coordinator wakeup.
 */

import { spawnSync } from "node:child_process";
import {
  listAllWorkstreams,
  MAX_REPLY_TEXT,
  PICKUP_MS,
  snoozeWorkstreamItem,
  submitHumanAnswer,
} from "./coord.mjs";
import { createInboxSession } from "./core.mjs";
import {
  groupAgentsByBucket,
  requireWorkstreamKey,
  STATUS_BUCKET_LABELS,
  STATUS_BUCKET_ORDER,
  workstreamBare,
  workstreamFamily,
} from "./workstream.mjs";

const ESC = "\x1b[";
const REFRESH_MS = 5_000;
const KIND_COLOR = {
  broken: "31",
  approve: "32",
  decide: "33",
  "moot?": "90",
  todo: "36",
};
const ANSWER_WORD = {
  yes: "Yes",
  no: "No",
  done: "Done (I did it myself)",
  reply: "Reply",
};

export function resolveTimezone() {
  return process.env.X_HARNESS_TZ || process.env.AGENT_INBOX_TZ || "America/New_York";
}

export function guessKind(text) {
  const s = String(text ?? "");
  if (/\bmoot\b/i.test(s)) return "moot?";
  const asks = s.includes("?");
  if (asks && /^(ok to|okay to|merge\b|delete\b|ship\b|re-?subscribe\b|approve\b)/i.test(s)) {
    return "approve";
  }
  if (asks) return "decide";
  if (/^type \/|\brun in any tab\b|\brun: !/i.test(s)) return "todo";
  if (
    /^(send|reply|email|call|sign|pay|book|review|check|look|read|test|try|confirm|type|run|kill|set|export|fix)\b/i.test(
      s
    )
  ) {
    return "todo";
  }
  return "decide";
}

// A "yes" to anything that sounds irreversible or outward-facing requires a second press.
export function needsConfirm(text) {
  return /\b(delet\w*|merg\w*|send\w*|sent|unsubscrib\w*|prod|production)\b/i.test(String(text ?? ""));
}

export function tomorrowNine(now = Date.now(), timeZone = resolveTimezone()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value);
  const noonUtc = Date.UTC(get("year"), get("month") - 1, get("day") + 1, 12);
  const off =
    new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "shortOffset" })
      .formatToParts(noonUtc)
      .find((p) => p.type === "timeZoneName")?.value ?? "GMT-5";
  const m = /GMT([+-])(\d+)(?::(\d+))?/.exec(off);
  const mins = m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)) : -300;
  const d = new Date(noonUtc);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 9) - mins * 60_000;
}

export function formatAge(ms, now = Date.now()) {
  if (ms === undefined || ms === null) return "?";
  const min = Math.max(0, Math.round((now - ms) / 60_000));
  if (min < 60) return `${min}m`;
  const h = Math.round(min / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

export function sentLabel(sent, now = Date.now()) {
  if (!sent) return null;
  const what = sent.answer === "reply" ? "reply" : sent.answer;
  return now - sent.created_at >= PICKUP_MS
    ? `${what} not picked up (${formatAge(sent.created_at, now)})`
    : `${what} sent, waiting for coordinator`;
}

export function itemKey(item) {
  return `${item.workstream}:${item.section}:${item.id}`;
}

export function sortTriageItems(items) {
  return [...items].sort((a, b) => {
    if ((a.kind === "broken") !== (b.kind === "broken")) return a.kind === "broken" ? -1 : 1;
    return (a.since_at ?? Infinity) - (b.since_at ?? Infinity);
  });
}

export function loadTriageData(db, { workstream: wsInput, now = Date.now() } = {}) {
  const workstream = wsInput ? requireWorkstreamKey(db, wsInput) : null;
  const rows = workstream
    ? db.all(
        `SELECT * FROM workstream_items
         WHERE section IN ('waiting', 'broken') AND workstream = ?
         ORDER BY since_at ASC`,
        workstream
      )
    : db.all(
        `SELECT * FROM workstream_items
         WHERE section IN ('waiting', 'broken')
         ORDER BY since_at ASC`
      );

  const pendingAnswers = workstream
    ? db.all(
        `SELECT * FROM human_answers
         WHERE handled_at IS NULL AND workstream = ?
         ORDER BY id ASC`,
        workstream
      )
    : db.all(
        `SELECT * FROM human_answers
         WHERE handled_at IS NULL
         ORDER BY id ASC`
      );

  const answersByKey = new Map();
  for (const a of pendingAnswers) {
    const k = `${a.workstream}:${a.item_id}`;
    if (!answersByKey.has(k)) answersByKey.set(k, []);
    answersByKey.get(k).push(a);
  }

  const items = [];
  for (const r of rows) {
    const candidates = answersByKey.get(`${r.workstream}:${r.id}`) ?? [];
    let latest = null;
    for (const a of candidates) {
      if (a.created_at < r.since_at - 60_000) continue;
      if (a.item_text_snapshot && a.item_text_snapshot !== r.text) continue;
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

    const activeSnooze = r.snoozed_until && r.snoozed_until > now ? r.snoozed_until : null;
    items.push({
      workstream: r.workstream,
      id: r.id,
      section: r.section,
      kind: r.section === "broken" ? "broken" : guessKind(r.text),
      text: r.text,
      since_at: r.since_at,
      since_iso: new Date(r.since_at).toISOString(),
      pushed_at: r.pushed_at ?? null,
      pushed_iso: r.pushed_at ? new Date(r.pushed_at).toISOString() : null,
      snoozed_until: activeSnooze,
      snoozed_until_iso: activeSnooze ? new Date(activeSnooze).toISOString() : null,
      sent: latest,
    });
  }

  const sorted = sortTriageItems(items);
  const allStreams = listAllWorkstreams(db);
  const streams = workstream ? allStreams.filter((s) => s.name === workstream) : allStreams;
  const openCount = sorted.filter((i) => !i.snoozed_until).length;

  const extraRows = workstream
    ? db.all(
        `SELECT workstream, id, section, text, since_at, updated_at
           FROM workstream_items
          WHERE workstream = ? AND section IN ('done', 'in_flight', 'queued')
          ORDER BY updated_at DESC`,
        workstream
      )
    : db.all(
        `SELECT workstream, id, section, text, since_at, updated_at
           FROM workstream_items
          WHERE section IN ('done', 'in_flight', 'queued')
          ORDER BY updated_at DESC`
      );

  let agents = [];
  try {
    const session = createInboxSession(db, { autoRegister: false });
    const online = session.listAgents(false);
    // An `_ops/<ws>` coordinator's builders may still be registered under `<project>/<ws>`.
    const family = workstream ? new Set(workstreamFamily(db, workstream)) : null;
    agents = family ? online.filter((a) => family.has(a.workstream)) : online;
  } catch {
    agents = [];
  }
  const agentBuckets = groupAgentsByBucket(agents);

  return {
    items: sorted,
    streams,
    open_count: openCount,
    snoozed_count: sorted.length - openCount,
    done_items: extraRows.filter((r) => r.section === "done"),
    working_items: extraRows.filter((r) => r.section === "in_flight"),
    idle_items: extraRows.filter((r) => r.section === "queued"),
    agent_buckets: agentBuckets,
  };
}

export function formatPlainTriage(data, now = Date.now()) {
  const open = data.items.filter((i) => !i.snoozed_until);
  const snoozed = data.snoozed_count;
  const oldestItem = open.find((i) => i.kind !== "broken") ?? open[0];
  const ab = data.agent_buckets || { needs_you: [], done: [], working: [], idle: [] };
  const doneItems = data.done_items || [];
  const workingItems = data.working_items || [];
  const idleItems = data.idle_items || [];

  const lines = [
    `Triage Inbox: ${open.length} waiting${ab.needs_you.length ? `, ${ab.needs_you.length} agent(s) needing you` : ""}${open.length ? `, oldest ${formatAge(oldestItem?.since_at, now)}` : ""}${snoozed ? ` (${snoozed} snoozed)` : ""}`,
  ];

  const fmtAgent = (a) => {
    const ws = a.workstream || "-";
    const note = a.state_note || a.summary || "";
    const unread = a.unread_count ? `, unread=${a.unread_count}` : "";
    return `  ${ws.padEnd(12)} agent    ${a.name} (${a.harness}${unread})${note ? ` — ${note}` : ""}`;
  };

  const bucketLines = {
    needs_you: [
      ...open.map((i) => {
        const sent = sentLabel(i.sent, now);
        return `  ${i.workstream.padEnd(12)} ${i.kind.padEnd(8)} ${formatAge(i.since_at, now).padStart(4)}  [${i.id}] ${sent ? `(${sent}) ` : ""}${i.text}`;
      }),
      ...ab.needs_you.map(fmtAgent),
    ],
    done: [
      ...doneItems.map((i) => `  ${i.workstream.padEnd(12)} done     ${formatAge(i.updated_at || i.since_at, now).padStart(4)}  [${i.id}] ${i.text}`),
      ...ab.done.map(fmtAgent),
    ],
    working: [
      ...workingItems.map((i) => `  ${i.workstream.padEnd(12)} active   ${formatAge(i.since_at, now).padStart(4)}  [${i.id}] ${i.text}`),
      ...ab.working.map(fmtAgent),
    ],
    idle: [
      ...idleItems.map((i) => `  ${i.workstream.padEnd(12)} queued   ${formatAge(i.since_at, now).padStart(4)}  [${i.id}] ${i.text}`),
      ...ab.idle.map(fmtAgent),
    ],
  };

  for (const key of STATUS_BUCKET_ORDER) {
    const entries = bucketLines[key];
    lines.push("", `## ${STATUS_BUCKET_LABELS[key]} (${entries.length})`);
    if (entries.length) {
      lines.push(...entries);
    } else {
      lines.push("  (none)");
    }
  }
  return lines.join("\n");
}

function tmux(args) {
  const r = spawnSync("tmux", args, { encoding: "utf8" });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

export function openCoordinatorTab(stream, wsName, { sharedTitle = false } = {}) {
  if (stream?.tmux_target) {
    const target = stream.tmux_target;
    const winTarget = target.includes(".") ? target.slice(0, target.lastIndexOf(".")) : target;
    if (tmux(["select-window", "-t", winTarget]).ok) {
      tmux(["select-pane", "-t", target]);
      return `Switched to ${wsName} coordinator (${target}).`;
    }
  }
  if (sharedTitle) {
    return `No tmux target recorded for ${wsName}, and its "${workstreamBare(wsName)} Coordinator" tab title is shared with another project.`;
  }
  const session = process.env.X_HARNESS_TMUX_SESSION || process.env.INBOX_SESSION || "dev";
  const r = tmux(["list-windows", "-t", session, "-F", "#{window_index}\t#{window_name}"]);
  if (!r.ok) return `No tmux target recorded for ${wsName} and session "${session}" not found.`;
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const want = norm(workstreamBare(wsName));
  const wins = r.out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      const [index = "", name = ""] = l.split("\t");
      return { index, name };
    });
  const hit =
    wins.find((w) => norm(w.name) === `${want}coordinator`) ??
    wins.find((w) => norm(w.name).includes(want) && /coordinator|coord/i.test(w.name));
  if (!hit) return `No "${wsName} Coordinator" tab found in tmux session "${session}".`;
  return tmux(["select-window", "-t", `${session}:${hit.index}`]).ok
    ? `Switched to the ${wsName} coordinator tab.`
    : `Couldn't switch to tab ${hit.index}.`;
}

function fit(s, width) {
  if (width <= 0) return "";
  return s.length <= width ? s.padEnd(width) : `${s.slice(0, Math.max(0, width - 1))}…`;
}

function wrap(s, width) {
  const out = [];
  let line = "";
  for (const word of String(s).split(" ")) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) out.push(line);
  return out;
}

export function runInteractiveTriage(db, { workstream } = {}) {
  const tz = resolveTimezone();
  let data = loadTriageData(db, { workstream });
  let selKey;
  let top = 0;
  let detail = false;
  let showSnoozed = false;
  let note = "";
  let confirming;
  let reply;
  const out = process.stdout;

  const visible = () => data.items.filter((i) => showSnoozed || !i.snoozed_until);
  const selIndex = () => {
    const items = visible();
    const n = items.findIndex((i) => itemKey(i) === selKey);
    return n >= 0 ? n : 0;
  };
  const current = () => visible()[selIndex()];

  const reload = () => {
    const before = visible();
    const at = selIndex();
    data = loadTriageData(db, { workstream });
    if (selKey && !visible().some((i) => itemKey(i) === selKey)) {
      const next =
        before.slice(at + 1).find((i) => visible().some((v) => itemKey(v) === itemKey(i))) ??
        before
          .slice(0, at)
          .reverse()
          .find((i) => visible().some((v) => itemKey(v) === itemKey(i)));
      selKey = next ? itemKey(next) : undefined;
      if (detail && !next) detail = false;
    }
  };

  const sendAnswer = (item, answer, text) => {
    try {
      const res = submitHumanAnswer(db, {
        workstream: item.workstream,
        itemId: item.id,
        answer,
        replyText: text,
        by: "triage",
      });
      reload();
      if (res.skipped) {
        return `Already sent ${answer} for [${item.id}]; waiting for coordinator.`;
      }
      const wake = res.notified
        ? res.notified.online
          ? ` Notified live coordinator (${res.notified.coordinator}).`
          : ` Queued for ${res.notified.coordinator} (offline).`
        : " Saved (no coordinator registered for this workstream yet).";
      return `${ANSWER_WORD[answer]} recorded for [${item.id}] in ${item.workstream}.${wake}`;
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };

  const render = () => {
    const cols = out.columns || 100;
    const rows = out.rows || 30;
    const now = Date.now();
    const items = visible();
    const sel = selIndex();
    if (!selKey && items[0]) selKey = itemKey(items[0]);

    const lines = [];
    const open = data.items.filter((i) => !i.snoozed_until);
    const snoozed = data.items.length - open.length;
    const oldest = open.length ? formatAge(Math.min(...open.map((i) => i.since_at ?? now)), now) : "-";
    const t = new Date(now).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    lines.push(
      `${ESC}1m${fit(
        ` X-HARNESS TRIAGE · ${open.length} waiting · oldest ${oldest}${snoozed ? ` · ${snoozed} snoozed${showSnoozed ? " (shown)" : ""}` : ""} · ${t}`,
        cols
      )}${ESC}0m`
    );

    const per = data.streams
      .map(
        (s) =>
          `${s.emoji || ""} ${s.name} ${s.waiting}${s.owner_online ? "" : " (offline)"}`.trim()
      )
      .join(" · ");
    lines.push(`${ESC}2m${fit(` ${per || "no workstreams"}`, cols)}${ESC}0m`);
    lines.push("─".repeat(cols));

    const footer = 2;
    const bodyRows = Math.max(1, rows - lines.length - footer);

    if (!items.length) {
      lines.push(
        fit(
          snoozed ? ` Nothing waiting on you (${snoozed} snoozed; z shows them).` : " Nothing waiting on you.",
          cols
        )
      );
    } else if (detail) {
      const i = items[sel];
      const sent = sentLabel(i.sent, now);
      const body = [
        `${i.workstream} · ${i.kind} · [${i.id}] (${i.section})`,
        `Waiting since ${new Date(i.since_at).toLocaleString("en-US")} (${formatAge(i.since_at, now)})`,
        `Pushed: ${i.pushed_at ? new Date(i.pushed_at).toLocaleString("en-US") : "no"}`,
        ...(i.snoozed_until
          ? [`Snoozed until ${new Date(i.snoozed_until).toLocaleString("en-US", { timeZone: tz })} (${tz})`]
          : []),
        ...(sent
          ? [
              `Your answer: ${sent}${i.sent?.reply_text ? `: "${i.sent.reply_text}"` : ""} (sent ${formatAge(i.sent.created_at, now)} ago)`,
            ]
          : []),
        "",
        ...wrap(i.text, cols - 4),
      ];
      for (const l of body.slice(0, bodyRows)) lines.push(fit(`  ${l}`, cols));
    } else {
      if (sel < top) top = sel;
      if (sel >= top + bodyRows) top = sel - bodyRows + 1;
      for (const [n, i] of items.slice(top, top + bodyRows).entries()) {
        const idx = top + n;
        const head = ` ${i.workstream.padEnd(10)} `;
        const kind = i.kind.padEnd(8);
        const sent = sentLabel(i.sent, now);
        const mark = i.snoozed_until ? "(snoozed) " : sent ? `(${sent}) ` : "";
        const rest = ` ${formatAge(i.since_at, now).padStart(4)}  ${mark}${i.text}`;
        const text = fit(rest, cols - head.length - kind.length);
        const late = i.sent && now - i.sent.created_at >= PICKUP_MS;
        const tint = i.snoozed_until ? `${ESC}2m` : late ? `${ESC}31m` : sent ? `${ESC}36m` : "";
        const row = `${head}${ESC}${KIND_COLOR[i.kind] || "33"}m${kind}${ESC}39m${tint}${text}${tint ? `${ESC}22;39m` : ""}`;
        lines.push(idx === sel ? `${ESC}7m${row}${ESC}0m` : row);
      }
    }

    while (lines.length < rows - footer) lines.push("");
    if (reply) {
      lines.push(fit(` Reply to [${current()?.id ?? "?"}]: ${reply.text}▏`, cols));
      lines.push(`${ESC}2m${fit(" [enter] send  [esc] cancel", cols)}${ESC}0m`);
    } else {
      lines.push(fit(note ? ` ${note}` : "", cols));
      const keys =
        " [y/n] yes/no  [r] reply  [d] did it  [s] snooze  [o] open tab  [enter] details  [j/k] move  [z] snoozed  [R] refresh  [q] quit";
      lines.push(`${ESC}2m${fit(keys, cols)}${ESC}0m`);
    }
    out.write(`${ESC}H${lines.map((l) => `${l}${ESC}K`).join("\r\n")}`);
  };

  const quit = () => {
    out.write(`${ESC}?2004l${ESC}?25h${ESC}?1049l`);
    process.stdin.setRawMode?.(false);
    db.close();
    process.exit(0);
  };

  out.write(`${ESC}?1049h${ESC}?25l${ESC}?2004h${ESC}2J`);
  process.stdin.setRawMode?.(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  const handleTyping = (key) => {
    if (key === "\x1b" || key === "\x03") {
      reply = undefined;
      note = "Reply cancelled.";
    } else if (key === "\r" || key === "\n") {
      const item = data.items.find((i) => itemKey(i) === reply.key);
      const text = reply.text.replace(/\s+/g, " ").trim();
      reply = undefined;
      note = !item
        ? "That item is gone; nothing sent."
        : !text
          ? "Empty reply; nothing sent."
          : sendAnswer(item, "reply", text);
    } else if (key === "\x7f" || key === "\b") {
      reply.text = reply.text.slice(0, -1);
    } else if (key === "\x15") {
      reply.text = "";
    } else if (key.length === 1 && key >= " " && reply.text.length < MAX_REPLY_TEXT) {
      reply.text += key;
    }
  };

  const handleKey = (key) => {
    if (reply) return handleTyping(key);
    note = "";
    const items = visible();
    const n = items.length;
    const sel = selIndex();
    const item = items[sel];
    const wasConfirming = confirming;
    confirming = undefined;

    const move = (to) => {
      const target = items[Math.max(0, Math.min(n - 1, to))];
      if (target) selKey = itemKey(target);
    };

    if (key === "q" || key === "\x03") quit();
    else if (key === "j" || key === `${ESC}B`) move(sel + 1);
    else if (key === "k" || key === `${ESC}A`) move(sel - 1);
    else if (key === "g") move(0);
    else if (key === "G") move(n - 1);
    else if (key === "\r" || key === "\n") detail = !detail && n > 0;
    else if (key === "\x1b" && detail) detail = false;
    else if (key === "R") {
      reload();
      note = "Refreshed.";
    } else if (key === "z") {
      showSnoozed = !showSnoozed;
      note = showSnoozed ? "Showing snoozed items." : "Hiding snoozed items.";
    } else if (!item) {
      return;
    } else if (key === "o") {
      const stream = data.streams.find((s) => s.name === item.workstream);
      const bareName = workstreamBare(item.workstream);
      const sharedTitle = data.streams.filter((s) => workstreamBare(s.name) === bareName).length > 1;
      note = openCoordinatorTab(stream, item.workstream, { sharedTitle });
    } else if (key === "y") {
      const k = itemKey(item);
      if (needsConfirm(item.text) && wasConfirming !== k) {
        confirming = k;
        note = `Hard to undo — press y again to confirm [${item.id}], any other key to cancel.`;
      } else {
        note = sendAnswer(item, "yes");
      }
    } else if (key === "n") {
      note = sendAnswer(item, "no");
    } else if (key === "d") {
      note = sendAnswer(item, "done");
    } else if (key === "r") {
      reply = { key: itemKey(item), text: "" };
    } else if (key === "s") {
      const now = Date.now();
      if (item.snoozed_until) {
        snoozeWorkstreamItem(db, { workstream: item.workstream, itemId: item.id, until: null });
        note = `[${item.id}] is back in the list.`;
      } else {
        const until = tomorrowNine(now, tz);
        snoozeWorkstreamItem(db, { workstream: item.workstream, itemId: item.id, until });
        note = `[${item.id}] snoozed until ${new Date(until).toLocaleString("en-US", {
          timeZone: tz,
          weekday: "short",
          hour: "numeric",
          minute: "2-digit",
        })} (z shows snoozed).`;
      }
      const at = sel;
      reload();
      if (!showSnoozed && !item.snoozed_until) {
        const rest = visible();
        const next = rest[Math.min(at, rest.length - 1)];
        selKey = next ? itemKey(next) : undefined;
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    for (const part of chunk.split(/(\x1b\[200~[\s\S]*?(?:\x1b\[201~|$))/)) {
      if (part.startsWith(`${ESC}200~`)) {
        const text = part.slice(6).replace(/\x1b\[201~$/, "").replace(/\s+/g, " ");
        if (reply) reply.text = (reply.text + text).slice(0, MAX_REPLY_TEXT);
        else note = "Paste ignored: press r to reply, then paste.";
        continue;
      }
      for (const key of part.match(/\x1b\[[A-D]|[\s\S]/g) ?? []) handleKey(key);
    }
    render();
  });

  out.on("resize", () => {
    out.write(`${ESC}2J`);
    render();
  });
  process.on("SIGTERM", quit);
  setInterval(() => {
    if (!reply) reload();
    render();
  }, REFRESH_MS);

  render();
}
