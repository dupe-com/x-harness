/**
 * `x-harness handoff candidates`: which live lanes should hand off, for the Orchestrator's
 * `/handoff all`.
 *
 * A lane is a live Claude Code session in a workstream folder. Its context size is read from the
 * last reply in its transcript, so no lane has to be asked. A lane at or above the yellow tier
 * (`resolveContextThresholds`) needs a handoff. Read-only: nothing here messages, closes or
 * restarts a session.
 */

import { spawnSync } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { contextTierFor, resolveContextThresholds } from "./context-tiers.mjs";
import { isPidAlive } from "./core.mjs";
import { claudeProjectSlug, findHandoffForCwd, HANDOFF_FRESH_MINUTES, isSharedHandoffDir } from "./memory.mjs";
import { whereIs, worktreeFolderOf } from "./workstream.mjs";

const TAIL_BYTES = 1_000_000;

/** Claude config folders that hold live sessions: $CLAUDE_CONFIG_DIR, ~/.claude and ~/.claude-*. */
export function claudeConfigDirs({ home = homedir(), env = process.env } = {}) {
  const dirs = [];
  const add = (d) => {
    if (d && !dirs.includes(d) && existsSync(join(d, "sessions"))) dirs.push(d);
  };
  add(env.CLAUDE_CONFIG_DIR);
  add(join(home, ".claude"));
  try {
    for (const name of readdirSync(home).sort()) {
      if (name.startsWith(".claude-")) add(join(home, name));
    }
  } catch {
    // an unreadable home has no extra accounts to find
  }
  return dirs;
}

function usageTokens(line) {
  if (!line.includes('"usage"')) return null;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || e.type !== "assistant" || e.isSidechain) return null;
  const u = e.message?.usage;
  if (!u || typeof u !== "object") return null;
  const total =
    Number(u.input_tokens || 0) + Number(u.cache_read_input_tokens || 0) + Number(u.cache_creation_input_tokens || 0);
  // Synthetic replies (an API error, an interrupt) carry an all-zero usage: not a measurement.
  return Number.isFinite(total) && total > 0 ? total : null;
}

function isCompactBoundary(line) {
  if (!line.includes("compact_boundary")) return false;
  try {
    const e = JSON.parse(line);
    return e?.type === "system" && e.subtype === "compact_boundary";
  } catch {
    return false;
  }
}

// Walks back to the last reply. A compaction with no reply after it means the size is not known:
// the reply before it measured the old, much larger window.
function lastUsageIn(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isCompactBoundary(lines[i])) return { tokens: null, compacted: true };
    const t = usageTokens(lines[i]);
    if (t !== null) return { tokens: t, compacted: false };
  }
  return null;
}

/**
 * Tokens in the context window as of the session's last main-thread reply: the input that reply
 * was given (fresh, cache-read and cache-written). Null when the transcript has no reply yet.
 */
export function contextTokensFromTranscript(filePath, opts = {}) {
  return readTranscriptContext(filePath, opts).tokens;
}

/** `{ tokens, compacted }`: `compacted` is true when the session compacted and has not replied since. */
export function readTranscriptContext(filePath, { tailBytes = TAIL_BYTES } = {}) {
  const none = { tokens: null, compacted: false };
  try {
    const size = statSync(filePath).size;
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    const fd = openSync(filePath, "r");
    try {
      readSync(fd, buf, 0, buf.length, start);
    } finally {
      closeSync(fd);
    }
    const lines = buf.toString("utf8").split("\n");
    if (start > 0) lines.shift();
    const hit = lastUsageIn(lines);
    if (hit || start === 0) return hit || none;
    // The tail held no reply (one very long tool result can fill it): read the whole file.
    return lastUsageIn(readFileSync(filePath, "utf8").split("\n")) || none;
  } catch {
    return none;
  }
}

/** One shell word: single-quoted, with each single quote inside written as '\''. */
export function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

/** The command a lane runs to get its handoff file's path, with its folder and name already quoted. */
export function handoffPathCommand(cwd, handoffName = null) {
  const name = handoffName ? ` --name ${shellQuote(handoffName)}` : "";
  return `x-harness handoff path --rotate --cwd ${shellQuote(cwd)}${name}`;
}

/** Process ids above this one, nearest first: the session that ran the command is among them. */
export function ancestorPids(pid = process.ppid, { runner = spawnSync, depth = 12 } = {}) {
  const out = [];
  let cur = Number(pid);
  for (let i = 0; i < depth && Number.isInteger(cur) && cur > 1; i++) {
    out.push(cur);
    const r = runner("ps", ["-o", "ppid=", "-p", String(cur)], { encoding: "utf8" });
    cur = Number(String(r?.stdout || "").trim());
  }
  return out;
}

/** The transcript of a session: under its folder's project slug, else wherever its id is found. */
export function findTranscript(sessionId, cwd, configDirs) {
  if (!sessionId) return null;
  const file = `${sessionId}.jsonl`;
  for (const cfg of configDirs) {
    const direct = join(cfg, "projects", claudeProjectSlug(cwd), file);
    if (existsSync(direct)) return direct;
  }
  for (const cfg of configDirs) {
    const projects = join(cfg, "projects");
    let names;
    try {
      names = readdirSync(projects);
    } catch {
      continue;
    }
    for (const name of names) {
      const p = join(projects, name, file);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

/**
 * Live interactive Claude sessions on every account. `unreadable` lists session files of a live
 * process that could not be parsed, so a caller can tell a partial list from a whole one.
 */
export function discoverLiveClaudeSessions(configDirs, { isAlive = isPidAlive } = {}) {
  const sessions = [];
  const unreadable = [];
  const seen = new Set();
  for (const cfg of configDirs) {
    const sdir = join(cfg, "sessions");
    let names;
    try {
      names = readdirSync(sdir);
    } catch {
      unreadable.push(sdir);
      continue;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const full = join(sdir, name);
      let d;
      try {
        d = JSON.parse(readFileSync(full, "utf8"));
      } catch {
        const pid = Number(name.slice(0, -5));
        if (Number.isInteger(pid) && isAlive(pid)) unreadable.push(full);
        continue;
      }
      if (!d?.pid || d.kind !== "interactive" || seen.has(d.pid) || !isAlive(d.pid)) continue;
      seen.add(d.pid);
      sessions.push({ ...d, account: cfg });
    }
  }
  return { sessions, unreadable };
}

/**
 * One row per live lane, with a verdict:
 *   ask      at or above the yellow tier, idle, no fresh handoff yet: ask it to hand off
 *   busy     needs one but is not idle: leave it this time
 *   written  needs one and wrote it since it started: ready for the user to clear
 *   ok       below the yellow tier
 *   unknown  its context size could not be read
 *   by_hand  a non-Claude lane (agy and others): its context size is not readable from outside
 *   self     the session that is asking
 * Sessions outside a workstream (a main checkout, a scratch folder) are counted, not listed.
 *
 * `registered` is x-harness's own session list (`listWorkstreamSessions`). It adds the non-Claude
 * lanes, and gives a workstream to a Claude session whose folder has none (a coordinator started
 * in the repo folder). `registeredFailed` says that list could not be read.
 */
export function listHandoffCandidates({
  home = homedir(),
  env = process.env,
  configDirs = claudeConfigDirs({ home, env }),
  thresholds = resolveContextThresholds({ env, home }),
  isAlive = isPidAlive,
  where = whereIs,
  registered = [],
  registeredFailed = false,
  ancestors = ancestorPids,
} = {}) {
  const { sessions, unreadable } = discoverLiveClaudeSessions(configDirs, { isAlive });
  const selfSocket = env.CLAUDE_CODE_MESSAGING_SOCKET || null;
  // The asking session: named by the environment, else the nearest session above this process.
  let selfPid = Number(env.CLAUDE_PID) || null;
  if (!selfPid && !selfSocket) {
    const live = new Set(sessions.map((s) => s.pid));
    selfPid = ancestors().find((p) => live.has(p)) || null;
  }
  const perCwd = new Map();
  for (const s of sessions) perCwd.set(String(s.cwd || ""), (perCwd.get(String(s.cwd || "")) || 0) + 1);
  // Only a coordinator's or Orchestrator's row is trusted for this: a solo session that registered
  // from a main checkout must not turn into a lane.
  const registeredClaude = registered.filter(
    (r) =>
      r && r.online && r.harness === "claude" && r.workstream && r.cwd && (r.role === "coordinator" || r.role === "orchestrator")
  );
  const rows = [];
  let outside = 0;

  for (const s of sessions) {
    const cwd = String(s.cwd || "");
    let w = cwd ? where(cwd) : { ws: null };
    if (!w.ws) {
      const reg = registeredClaude.find((r) => r.cwd === cwd);
      if (reg) w = { ws: reg.workstream, key: reg.workstream, role: reg.role || null };
    }
    const isSelf = (selfPid && s.pid === selfPid) || (selfSocket && s.messagingSocketPath === selfSocket);
    if (!w.ws && !isSelf) {
      outside += 1;
      continue;
    }

    const transcript = findTranscript(s.sessionId, cwd, configDirs);
    const ctx = transcript ? readTranscriptContext(transcript) : { tokens: null, compacted: false };
    const tokens = ctx.tokens;
    const tier = tokens === null ? null : contextTierFor(tokens, thresholds);

    // A shared folder keys its handoff on the session's name, so the lane must pass --name. A title
    // Claude Code made up by itself changes as the work does, so it is not a name to key on.
    const shared = isSharedHandoffDir(cwd);
    const named = typeof s.name === "string" && s.name.trim() && s.nameSource !== "auto";
    const handoffName = shared && named ? s.name.trim() : null;
    const found = findHandoffForCwd({ cwd, home, sessionName: handoffName });
    // Only a handoff this conversation wrote counts: newer than its start (a /clear starts a new
    // one in the same process), not yet picked up, and recent enough to be loaded.
    const since = Number(s.sessionSince || s.startedAt || 0);
    const written = Boolean(
      found && !found.consumed && found.age_minutes < HANDOFF_FRESH_MINUTES && found.mtime_sec * 1000 >= since
    );

    let verdict;
    let reason = null;
    if (isSelf) verdict = "self";
    else if (tokens === null) {
      verdict = "unknown";
      reason = !transcript
        ? "its transcript was not found"
        : ctx.compacted
          ? "it compacted and has not replied since"
          : "no reply in its transcript yet";
    } else if (tier === "green") verdict = "ok";
    else if (perCwd.get(cwd) > 1) {
      // One folder holds one handoff file, so it can't say which of the sessions wrote it.
      verdict = "by_hand";
      reason = `${perCwd.get(cwd)} sessions share this folder: type /handoff in the one to keep`;
    } else if (written) verdict = "written";
    else if (shared && !handoffName) {
      verdict = "by_hand";
      reason = "an unnamed session in a shared folder: name it (/rename), then type /handoff there";
    } else if (s.status !== "idle") {
      verdict = "busy";
      reason = s.status === "busy" ? "in the middle of a turn" : `not idle (status: ${s.status || "none"})`;
    } else verdict = "ask";

    rows.push({
      verdict,
      reason,
      workstream: w.key || w.ws || null,
      folder: worktreeFolderOf(cwd),
      role: w.role || null,
      harness: "claude",
      name: s.name || null,
      pid: s.pid,
      session_id: s.sessionId || null,
      cwd,
      status: s.status || null,
      socket: s.messagingSocketPath || null,
      tmux: s.tmux || null,
      account: s.account,
      tokens,
      tier,
      handoff_name: handoffName,
      handoff_command: handoffPathCommand(cwd, handoffName),
      handoff: found
        ? { path: found.path, age_minutes: found.age_minutes, consumed: found.consumed, title: found.title }
        : null,
    });
  }

  const claudePids = new Set(sessions.map((s) => s.pid));
  for (const r of registered) {
    if (!r || !r.online || r.harness === "claude" || claudePids.has(r.pid)) continue;
    if (!r.workstream) {
      outside += 1;
      continue;
    }
    rows.push({
      verdict: "by_hand",
      reason: `a ${r.harness || "non-Claude"} lane: its context size can't be read from here; type /handoff in its tab if it needs one`,
      workstream: r.workstream,
      folder: r.cwd ? worktreeFolderOf(r.cwd) : null,
      role: r.role || null,
      harness: r.harness || null,
      name: r.name || null,
      pid: r.pid ?? null,
      session_id: null,
      cwd: r.cwd || null,
      status: r.state || null,
      socket: null,
      tmux: r.tmux_target || null,
      account: null,
      tokens: null,
      tier: null,
      handoff_name: null,
      handoff_command: null,
      handoff: null,
    });
  }

  rows.sort(
    (a, b) =>
      String(a.workstream || "").localeCompare(String(b.workstream || "")) ||
      String(a.folder || "").localeCompare(String(b.folder || "")) ||
      (a.pid || 0) - (b.pid || 0)
  );

  const problems = unreadable.map((p) => `could not read ${p}`);
  if (registeredFailed) problems.push("x-harness's session list could not be read, so a running agy lane can't be ruled out");
  return { thresholds, incomplete: problems.length > 0, problems, outside, rows };
}

const VERDICT_WORDS = {
  ask: "needs a handoff",
  busy: "needs a handoff, busy",
  written: "handoff written",
  ok: "fine",
  unknown: "unknown",
  by_hand: "by hand",
  self: "this session",
};

export function formatTokens(tokens) {
  return tokens === null || tokens === undefined ? "?" : `${Math.round(tokens / 1000)}K`;
}

/** Plain-text table for `x-harness handoff candidates` without --json. */
export function formatHandoffCandidates(result) {
  const lines = [];
  let ws = Symbol("none");
  for (const r of result.rows) {
    if (r.workstream !== ws) {
      ws = r.workstream;
      lines.push(`${ws || "(no workstream)"}`);
    }
    const size = r.tier ? `${formatTokens(r.tokens)} ${r.tier}` : "?";
    const extra = r.verdict === "written" && r.handoff ? ` (${r.handoff.age_minutes}m ago)` : r.reason ? ` (${r.reason})` : "";
    lines.push(`  ${r.folder || r.name || r.pid}  ${size}  ${VERDICT_WORDS[r.verdict] || r.verdict}${extra}`);
  }
  if (result.rows.length === 0) lines.push("No live lanes.");
  if (result.outside > 0) lines.push(`${result.outside} session(s) outside any workstream were left out.`);
  lines.push(`Yellow at ${formatTokens(result.thresholds.yellow)}, red at ${formatTokens(result.thresholds.red)}.`);
  for (const p of result.problems) lines.push(`error: ${p}`);
  return lines.join("\n");
}
