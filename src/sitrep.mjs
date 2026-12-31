/**
 * x-harness sitrep — instant AI-distilled situation reports for live coding sessions.
 *
 * Zero external dependencies (pure Node/Bun ESM). Absorbs `dupe-com/sitrep` with
 * lean Haiku invocation (`--no-session-persistence --tools "" --strict-mcp-config --setting-sources ""`)
 * that cuts per-brief cost ~18x while tracking the latest Haiku alias (`haiku` -> `claude-haiku-5-5`).
 *
 * Commands:
 *   x-harness sitrep [list]                          table of live local (+ optional SSH remote) sessions
 *   x-harness sitrep show [--session ID | --tty T]   detailed brief for one session
 *   x-harness sitrep statusline                      brief rows for statusline (reads JSON on stdin)
 *   x-harness sitrep refresh [--session ID | --all]  (re)generate cached AI briefs
 *   x-harness sitrep dump                            enriched sessions as JSON (used over SSH)
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const BRIEF_VERSION = 5;
/** How every sitrep prompt starts; search.mjs uses it to skip the logs these runs leave behind. */
export const SITREP_PROMPT_LEAD = "You are writing a terse situation report";
const TAIL_BYTES = 200_000;
const BRIEF_INPUT_CHARS = 7000;
const STALE_MIN_AGE_MS = 60_000;
const STALE_MTIME_PAD_MS = 30_000;
const LOCK_TTL_MS = 120_000;

const RESET = "\x1b[0m";
const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const GRN = "\x1b[32m";
const CYN = "\x1b[36m";
const YLW = "\x1b[33m";

export function defaultSitrepModel() {
  return process.env.X_HARNESS_SITREP_MODEL || process.env.SITREP_MODEL || "haiku";
}

function claudeDir(home = homedir()) {
  return process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
}

function cacheDir(home = homedir()) {
  return process.env.X_HARNESS_SITREP_CACHE || join(home, ".cache", "sitrep");
}

function encodeCwd(cwd) {
  return String(cwd || "").replace(/[/.]/g, "-");
}

export function transcriptPathForSession(sess, home = homedir()) {
  if (!sess?.cwd || !sess?.sessionId) return null;
  const p = join(claudeDir(home), "projects", encodeCwd(sess.cwd), `${sess.sessionId}.jsonl`);
  return existsSync(p) ? p : null;
}

function isPidAlive(pid) {
  if (!pid || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function pidTtyMap() {
  const map = new Map();
  try {
    const res = spawnSync("ps", ["-eo", "pid=,tty="], { encoding: "utf8", timeout: 2000 });
    if (res.status !== 0 || !res.stdout) return map;
    for (const line of res.stdout.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length === 2 && parts[1] !== "??") {
        const pid = Number(parts[0]);
        if (Number.isFinite(pid)) map.set(pid, parts[1]);
      }
    }
  } catch {
    // ignore
  }
  return map;
}

export function discoverClaudeSessions(home = homedir()) {
  const sdir = join(claudeDir(home), "sessions");
  if (!existsSync(sdir)) return [];
  const ttys = pidTtyMap();
  const out = [];
  for (const name of readdirSync(sdir)) {
    if (!name.endsWith(".json")) continue;
    try {
      const d = JSON.parse(readFileSync(join(sdir, name), "utf8"));
      if (!d?.pid || !isPidAlive(d.pid) || d.kind !== "interactive") continue;
      out.push({ ...d, tty: ttys.get(d.pid) || null });
    } catch {
      // ignore corrupt session files
    }
  }
  out.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return out;
}

function sessionStatusById(sessionId, home = homedir()) {
  const sdir = join(claudeDir(home), "sessions");
  if (!existsSync(sdir)) return null;
  try {
    for (const name of readdirSync(sdir)) {
      if (!name.endsWith(".json")) continue;
      try {
        const d = JSON.parse(readFileSync(join(sdir, name), "utf8"));
        if (d?.sessionId === sessionId) return d.status || null;
      } catch {
        // ignore
      }
    }
  } catch {
    // ignore
  }
  return null;
}

// ---------- transcript parsing ----------

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b && typeof b === "object" && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function isNoise(text) {
  const t = String(text || "").trimStart();
  if (!t || t.startsWith("<") || t.startsWith("[SYSTEM") || t.startsWith("Caveat:")) return true;
  if ((t.match(/❯ /g) || []).length >= 2) return true;
  if ((t.match(/\n\$ /g) || []).length >= 2) return true;
  return false;
}

function readTailUtf8(filePath, maxBytes = TAIL_BYTES) {
  const st = statSync(filePath);
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const buf = Buffer.alloc(len);
  const fd = openSync(filePath, "r");
  try {
    readSync(fd, buf, 0, len, start);
  } finally {
    closeSync(fd);
  }
  const lines = buf.toString("utf8").split("\n");
  if (start > 0 && lines.length > 0) lines.shift();
  return lines;
}

function scanPrompts(filePath, { firstOnly = false } = {}) {
  let found = null;
  try {
    const raw = readFileSync(filePath, "utf8");
    for (const line of raw.split("\n")) {
      if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) continue;
      try {
        const e = JSON.parse(line);
        if (e.isMeta) continue;
        const txt = textOf(e.message?.content);
        if (!isNoise(txt)) {
          found = txt.trim();
          if (firstOnly) return found;
        }
      } catch {
        // ignore malformed line
      }
    }
  } catch {
    return null;
  }
  return found;
}

export function parseTranscriptTail(filePath) {
  const info = { branch: null, lastPrompt: null, lastTs: null, log: [] };
  if (!filePath || !existsSync(filePath)) return info;
  let lines;
  try {
    lines = readTailUtf8(filePath, TAIL_BYTES);
  } catch {
    return info;
  }
  const log = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e || typeof e !== "object" || (e.type !== "user" && e.type !== "assistant")) continue;
    if (e.gitBranch) info.branch = e.gitBranch;
    if (e.timestamp) info.lastTs = e.timestamp;
    const msg = e.message || {};
    if (e.type === "user" && !e.isMeta) {
      const txt = textOf(msg.content);
      if (!isNoise(txt)) {
        info.lastPrompt = txt.trim();
        log.push(`USER: ${txt.trim().slice(0, 500)}`);
      }
    } else if (e.type === "assistant" && Array.isArray(msg.content)) {
      for (const b of msg.content) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
          log.push(`ASSISTANT: ${b.text.trim().slice(0, 500)}`);
        } else if (b.type === "tool_use") {
          const inp = JSON.stringify(b.input || {}).slice(0, 160);
          log.push(`TOOL ${b.name}: ${inp}`);
        }
      }
    }
  }
  info.log = log.slice(-120);
  if (!info.lastPrompt) {
    info.lastPrompt = scanPrompts(filePath);
  }
  return info;
}

// ---------- brief parsing, caching & generation ----------

export function briefCachePath(sessionId, home = homedir()) {
  return join(cacheDir(home), "briefs", `${sessionId}.json`);
}

export function sanitizeBriefLines(rawText) {
  const matched = String(rawText || "")
    .split("\n")
    .map((ln) => ln.trim())
    .filter((ln) => /^(ASK|DONE|NOW|NEXT):/.test(ln));

  return matched.slice(0, 4).map((ln) => {
    const idx = ln.indexOf(":");
    const key = ln.slice(0, idx).trim();
    let rest = ln.slice(idx + 1).trim();
    const limit = key === "ASK" ? 60 : 80;
    rest = rest.replace(
      /\s*([([]\s*\d+\s*(?:chars?|characters)?\.?\s*[)\]]|[—–-]\s*\d+\s*(?:chars?|characters))\s*$/i,
      ""
    );
    return rest.length <= limit ? `${key}: ${rest}` : `${key}: ${rest.slice(0, limit - 1)}…`;
  });
}

export function splitBriefParts(brief) {
  let ask = null;
  const rest = [];
  for (const ln of brief?.lines || []) {
    const idx = ln.indexOf(":");
    if (idx === -1) continue;
    const key = ln.slice(0, idx).trim();
    const val = ln.slice(idx + 1).trim();
    if (key === "ASK") {
      ask = val || null;
    } else {
      rest.push(ln);
    }
  }
  return { ask, statusLines: rest };
}

export function loadCachedBrief(sess, home = homedir()) {
  const p = briefCachePath(sess.sessionId, home);
  const t = transcriptPathForSession(sess, home);
  if (!existsSync(p)) {
    return { brief: null, stale: Boolean(t) };
  }
  try {
    const b = JSON.parse(readFileSync(p, "utf8"));
    let tMtimeMs = 0;
    if (t) {
      try {
        tMtimeMs = statSync(t).mtimeMs;
      } catch {
        tMtimeMs = 0;
      }
    }
    const genMs = (b.generated_at || 0) * 1000;
    const srcMs = (b.src_mtime || 0) * 1000;
    const stale =
      (b.v !== BRIEF_VERSION && b.v !== 4) ||
      (Boolean(t) && tMtimeMs > srcMs + STALE_MTIME_PAD_MS && Date.now() - genMs > STALE_MIN_AGE_MS);
    return { brief: b, stale };
  } catch {
    return { brief: null, stale: Boolean(t) };
  }
}

export function generateBrief(sess, { home = homedir(), model = defaultSitrepModel() } = {}) {
  const t = transcriptPathForSession(sess, home);
  if (!t) return null;
  const tail = parseTranscriptTail(t);
  if (!tail.log.length) return null;

  let excerpt = tail.log.join("\n").slice(-BRIEF_INPUT_CHARS);
  const founding = scanPrompts(t, { firstOnly: true });
  let ctx = "";
  if (founding) ctx += `FOUNDING ASK (how the session started): ${founding.slice(0, 400)}\n`;
  if (tail.lastPrompt && tail.lastPrompt !== founding) {
    ctx += `LATEST ASK (most recent request): ${tail.lastPrompt.slice(0, 400)}\n`;
  }
  if (ctx) excerpt = `${ctx}\n${excerpt}`;

  const prompt = [
    `${SITREP_PROMPT_LEAD} for a developer who just switched back to this terminal tab and needs to recall what's going on in this AI coding session. Below is the tail of the session transcript (USER/ASSISTANT/TOOL lines).`,
    "",
    "Output EXACTLY four lines, nothing else. Telegraphic style — drop articles and filler, plain language, no jargon. These render in a one-line status bar, so the character limits are HARD limits. Never annotate lines with character counts or anything else:",
    "ASK: <the session's mission, synthesized in your own words (NOT the ask quoted back), folding in how it evolved — MAX 55 characters>",
    "DONE: <what has been accomplished so far — MAX 70 characters>",
    "NOW: <what is in progress right now / what just happened — MAX 70 characters>",
    "NEXT: <the single next step, or what the session waits on from the developer — MAX 70 characters>",
    "",
    "TRANSCRIPT TAIL:",
    excerpt,
  ].join("\n");

  const cdir = cacheDir(home);
  mkdirSync(cdir, { recursive: true });

  const res = spawnSync(
    "claude",
    [
      "-p",
      "--model",
      model,
      "--no-session-persistence",
      "--tools",
      "",
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--setting-sources",
      "",
    ],
    {
      input: prompt,
      encoding: "utf8",
      timeout: 60_000,
      cwd: cdir,
    }
  );
  if (res.status !== 0 || !res.stdout) return null;

  const lines = sanitizeBriefLines(res.stdout);
  if (!lines.length) return null;

  const brief = {
    v: BRIEF_VERSION,
    model,
    lines,
    src_mtime: statSync(t).mtimeMs / 1000,
    generated_at: Date.now() / 1000,
  };
  const p = briefCachePath(sess.sessionId, home);
  mkdirSync(join(cdir, "briefs"), { recursive: true });
  writeFileSync(`${p}.tmp`, JSON.stringify(brief), "utf8");
  renameSync(`${p}.tmp`, p);
  return brief;
}

export function spawnBriefRefresh(sessionId, { binPath, home = homedir() } = {}) {
  if (!sessionId || !binPath) return;
  const briefsDir = join(cacheDir(home), "briefs");
  mkdirSync(briefsDir, { recursive: true });
  const lockFile = join(briefsDir, `${sessionId}.lock`);
  if (existsSync(lockFile)) {
    try {
      if (Date.now() - statSync(lockFile).mtimeMs < LOCK_TTL_MS) return;
    } catch {
      // stale or removed
    }
  }
  try {
    writeFileSync(lockFile, String(process.pid), "utf8");
    const child = spawn(process.execPath, [binPath, "sitrep", "refresh", "--session", sessionId], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  } catch {
    try {
      rmSync(lockFile, { force: true });
    } catch {
      // ignore
    }
  }
}

// ---------- remote SSH merge ----------

function getRemoteHost(home = homedir()) {
  const envHost = process.env.X_HARNESS_SITREP_REMOTE || process.env.SITREP_REMOTE;
  if (envHost) return envHost.trim();
  const cfg = join(home, ".config", "sitrep", "remote");
  if (existsSync(cfg)) {
    try {
      return readFileSync(cfg, "utf8").trim() || null;
    } catch {
      return null;
    }
  }
  return null;
}

function fetchRemoteSessions(host) {
  try {
    const res = spawnSync(
      "ssh",
      ["-o", "BatchMode=yes", "-o", "ConnectTimeout=3", host, "x-harness sitrep dump"],
      { encoding: "utf8", timeout: 20_000 }
    );
    if (res.status !== 0 || !res.stdout) return [];
    const arr = JSON.parse(res.stdout);
    if (!Array.isArray(arr)) return [];
    return arr.map((s) => ({ ...s, origin: host }));
  } catch {
    return [];
  }
}

function relTime(msOrIso) {
  if (msOrIso === null || msOrIso === undefined) return "?";
  let secs;
  if (typeof msOrIso === "string") {
    const ts = Date.parse(msOrIso);
    if (Number.isNaN(ts)) return "?";
    secs = (Date.now() - ts) / 1000;
  } else {
    secs = (Date.now() - Number(msOrIso)) / 1000;
  }
  if (secs < 60) return `${Math.max(0, Math.floor(secs))}s`;
  if (secs < 3600) return `${Math.floor(secs / 60)}m`;
  if (secs < 86400) return `${(secs / 3600).toFixed(1)}h`;
  return `${(secs / 86400).toFixed(1)}d`;
}

export function formatSitrepStatusLines(
  payload = {},
  { home = homedir(), binPath = null, refresh = true } = {}
) {
  const sid = payload.session_id || payload.conversation_id;
  const cwd = payload.cwd || payload.workspace?.current_dir;
  if (!sid || !cwd) return [];

  const sess = { sessionId: sid, cwd };
  const { brief, stale } = loadCachedBrief(sess, home);
  if (stale && refresh && binPath) {
    spawnBriefRefresh(sid, { binPath, home });
  }
  if (!brief) return [];

  const { ask, statusLines } = splitBriefParts(brief);
  const parts = {};
  for (const ln of statusLines) {
    const idx = ln.indexOf(":");
    if (idx === -1) continue;
    parts[ln.slice(0, idx).trim()] = ln.slice(idx + 1).trim();
  }

  const out = [];
  if (ask) {
    out.push(`${CYN}${BOLD}❯ ${ask}${RESET}`);
  }
  const busy = sessionStatusById(sid, home) === "busy";
  if (busy && parts.NOW) {
    out.push(`${GRN}⚙${RESET} ${DIM}NOW ${parts.NOW}${RESET}`);
  } else if (!busy && parts.NEXT) {
    out.push(`${YLW}${BOLD}⏸ NEXT${RESET} ${parts.NEXT}`);
  } else if (parts.NOW || parts.NEXT) {
    const k = parts.NOW ? "NOW" : "NEXT";
    out.push(`${DIM}${k} ${parts[k]}${RESET}`);
  }
  return out;
}

function enrichSession(sess, { home = homedir(), binPath = null } = {}) {
  if (sess.origin) return sess;
  const tail = parseTranscriptTail(transcriptPathForSession(sess, home));
  const { brief, stale } = loadCachedBrief(sess, home);
  if (stale && binPath) spawnBriefRefresh(sess.sessionId, { binPath, home });
  return {
    ...sess,
    branch: tail.branch,
    last_prompt: tail.lastPrompt,
    last_ts: tail.lastTs,
    brief,
    brief_stale: stale,
    project: basename(sess.cwd || "") || sess.cwd || "?",
  };
}

export function runSitrepCli(sub, flags = {}, { binPath = null, home = homedir() } = {}) {
  const cmd = sub || "list";

  if (cmd === "statusline") {
    let raw = "";
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      raw = "";
    }
    let payload = {};
    try {
      payload = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      return;
    }
    const rows = formatSitrepStatusLines(payload, { home, binPath, refresh: !flags["no-refresh"] });
    if (rows.length) process.stdout.write(`${rows.join("\n")}\n`);
    return;
  }

  let sessions = discoverClaudeSessions(home);
  const host = cmd === "list" || cmd === "show" ? getRemoteHost(home) : null;
  if (host && !flags.local) {
    sessions = sessions.concat(fetchRemoteSessions(host));
    sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  if (cmd === "dump") {
    console.log(JSON.stringify(sessions.map((s) => enrichSession(s, { home, binPath }))));
    return;
  }

  if (cmd === "refresh") {
    const model = flags.model || defaultSitrepModel();
    const targets = flags.all
      ? sessions
      : sessions.filter((s) => !flags.session || s.sessionId === flags.session);
    for (const s of targets) {
      const lockFile = join(cacheDir(home), "briefs", `${s.sessionId}.lock`);
      try {
        generateBrief(s, { home, model });
      } finally {
        try {
          rmSync(lockFile, { force: true });
        } catch {
          // ignore
        }
      }
    }
    if (!flags.quiet && flags.json) {
      console.log(JSON.stringify({ refreshed: targets.length, model }));
    }
    return;
  }

  if (cmd === "show") {
    const target =
      (flags.session && sessions.find((s) => s.sessionId === flags.session)) ||
      (flags.tty && sessions.find((s) => s.tty === String(flags.tty).replace("/dev/", ""))) ||
      sessions[0];
    if (!target) {
      console.error("x-harness sitrep: no matching live session found");
      process.exit(1);
    }
    const e = enrichSession(target, { home, binPath });
    const glyph = target.status === "busy" ? "⚙ working" : "⏸ waiting for you";
    console.log(`${e.project}  (${e.branch || "no branch"})   ${glyph} · ${relTime(target.statusUpdatedAt)}`);
    const { ask, statusLines } = splitBriefParts(e.brief);
    const headline = ask || (e.last_prompt && e.last_prompt.replace(/\s+/g, " "));
    if (headline) console.log(`\n❯ ${headline.slice(0, 200)}`);
    if (e.brief) {
      console.log("");
      for (const ln of statusLines) console.log(`  ${ln}`);
      if (e.brief_stale) console.log("  (refreshing…)");
    } else if (e.brief_stale) {
      console.log("\n  brief generating… (rerun in a few seconds)");
    }
    return;
  }

  // Default: list
  if (!sessions.length) {
    console.log("no live claude sessions");
    return;
  }
  const rows = sessions.map((s) => {
    const e = enrichSession(s, { home, binPath });
    const tty = s.origin ? `${s.origin}:${s.tty || "?"}` : s.tty || "?";
    const status = s.status === "busy" ? "⚙ working" : "⏸ waiting for you";
    const { ask } = splitBriefParts(e.brief);
    const prompt = (ask || e.last_prompt || "").replace(/\s+/g, " ").slice(0, 60);
    return [tty, e.project, e.branch || "-", status, relTime(s.statusUpdatedAt), prompt];
  });
  const widths = [0, 1, 2, 3, 4].map((i) => Math.max(...rows.map((r) => r[i].length)));
  for (const r of rows) {
    const cols = [0, 1, 2, 3, 4].map((i) => r[i].padEnd(widths[i])).join("  ");
    console.log(`${cols}  ${r[5]}`);
  }
}
