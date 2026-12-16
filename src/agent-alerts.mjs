/**
 * Agent attention state for tmux panes, and the alerts that go with it.
 *
 * Hooks record each agent's live state on its own tmux pane as the user option
 * `@agent_state` (blocked | done | working | idle). tmux formats read it directly,
 * so the status bar count and tab colors need no polling process:
 *
 *   #{n:#{S:#{W:#{P:#{?@agent_state,x,}}}}}                  agents
 *   #{n:#{S:#{W:#{P:#{?#{==:#{@agent_state},blocked},x,}}}}}  blocked
 *
 * `@agent_state_at` holds the epoch seconds of the last change.
 *
 * Alerts are iTerm notifications (OSC 9) written to the agent's own pane tty:
 *   - a `tmux -CC` (control mode) client gets the pane's raw bytes, so iTerm sees
 *     a plain OSC 9 whatever `allow-passthrough` says;
 *   - a normal client only gets it through tmux's DCS passthrough, which needs
 *     `allow-passthrough on`.
 * The sequence is picked from the attached clients, so neither kind gets two.
 *
 * Opt out with X_HARNESS_ALERTS=0, or { "terminal": { "alerts": false } } in the
 * x-harness config. Every function fails open: a hook must never break on tmux.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { resolveConfigPath } from "./context-tiers.mjs";
import { wrapTmuxPassthrough } from "./osc7501.mjs";

export const AGENT_STATES = ["blocked", "done", "working", "idle"];
const URGENCY = { blocked: 3, done: 2, working: 1, idle: 0 };

/** Claude Code Notification types that mean "a human must answer before work goes on". */
export const BLOCKING_NOTIFICATION_TYPES = new Set([
  "permission_prompt",
  "elicitation_dialog",
  "elicitation_url_dialog",
]);

function parseBool(value) {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value).trim().toLowerCase();
  if (["0", "false", "off", "no"].includes(s)) return false;
  if (["1", "true", "on", "yes"].includes(s)) return true;
  return null;
}

export function alertsEnabled({ env = process.env, home = homedir() } = {}) {
  const flag = parseBool(env.X_HARNESS_ALERTS);
  if (flag !== null) return flag;
  const cfgPath = resolveConfigPath({ env, home });
  if (existsSync(cfgPath)) {
    try {
      const v = JSON.parse(readFileSync(cfgPath, "utf8"))?.terminal?.alerts;
      if (typeof v === "boolean") return v;
    } catch {
      // Malformed config: default on
    }
  }
  return true;
}

export function mostUrgent(states) {
  let best = null;
  for (const s of states) {
    if (!(s in URGENCY)) continue;
    if (best === null || URGENCY[s] > URGENCY[best]) best = s;
  }
  return best;
}

function tmux(args, { runner = spawnSync, env = process.env } = {}) {
  try {
    const res = runner("tmux", args, { encoding: "utf8", timeout: 800, env });
    if (res.status !== 0) return null;
    return String(res.stdout ?? "");
  } catch {
    return null;
  }
}

/**
 * False when the Claude that ran this hook is nested inside another Claude in the
 * same pane (a `claude -p` started from a Bash tool or a script): its turns must
 * not overwrite the state of the session the human is driving. Walks up from
 * CLAUDE_PID's parent to the pane's shell looking for another claude process.
 * Without CLAUDE_PID (older Claude Code) it fails open.
 */
export function ownsPane(pane, { env = process.env, runner = spawnSync } = {}) {
  const claudePid = Number.parseInt(String(env.CLAUDE_PID ?? ""), 10);
  if (!Number.isInteger(claudePid) || claudePid <= 1) return true;
  const panePid = Number.parseInt((tmux(["display-message", "-p", "-t", pane, "#{pane_pid}"], { env, runner }) || "").trim(), 10);
  let ps;
  try {
    const res = runner("ps", ["-eo", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 1000 });
    if (res.status !== 0) return true;
    ps = String(res.stdout ?? "");
  } catch {
    return true;
  }
  const parent = new Map();
  const comm = new Map();
  for (const line of ps.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (!m) continue;
    parent.set(Number(m[1]), Number(m[2]));
    comm.set(Number(m[1]), m[3]);
  }
  // A session started with `exec claude` is the pane process itself.
  if (claudePid === panePid) return true;
  let cur = parent.get(claudePid) ?? 0;
  for (let depth = 0; depth < 16 && cur > 1; depth++) {
    // Name first: an outer `exec claude` is both a claude and the pane process.
    const name = (comm.get(cur) || "").split("/").pop();
    if (name === "claude") return false;
    if (cur === panePid) return true;
    cur = parent.get(cur) ?? 0;
  }
  return true;
}

/** The pane this hook's session owns, or null (outside tmux, or a nested Claude). */
export function currentPane(env = process.env, opts = {}) {
  if (!env.TMUX || !env.TMUX_PANE) return null;
  if (!ownsPane(env.TMUX_PANE, { env, ...opts })) return null;
  return env.TMUX_PANE;
}

export function readPaneState(pane, opts = {}) {
  if (!pane) return null;
  const out = tmux(["display-message", "-p", "-t", pane, "#{@agent_state}"], opts);
  const s = out === null ? "" : out.trim();
  return s || null;
}

/** Set (or with state=null, clear) the pane's @agent_state. Returns the previous state. */
export function setPaneState(pane, state, opts = {}) {
  if (!pane) return null;
  const prev = readPaneState(pane, opts);
  if (state) {
    tmux(["set-option", "-p", "-t", pane, "@agent_state", state], opts);
    tmux(["set-option", "-p", "-t", pane, "@agent_state_at", String(Math.floor(Date.now() / 1000))], opts);
  } else {
    tmux(["set-option", "-p", "-u", "-t", pane, "@agent_state"], opts);
    tmux(["set-option", "-p", "-u", "-t", pane, "@agent_state_at"], opts);
  }
  return prev;
}

/**
 * Pane facts used to decide whether an alert is worth sending.
 * `seen`: the pane is the active pane of the active window of an attached session,
 * and at least one attached client shows that session.
 */
export function paneContext(pane, opts = {}) {
  if (!pane) return null;
  const fmt = [
    "#{pane_tty}",
    "#{pane_active}",
    "#{window_active}",
    "#{session_attached}",
    "#{session_name}",
    "#{window_index}",
    "#{window_name}",
    // Resolves pane -> window -> global, so a pane-level setting counts.
    "#{allow-passthrough}",
  ].join("\t");
  const out = tmux(["display-message", "-p", "-t", pane, fmt], opts);
  if (!out) return null;
  const [tty, paneActive, windowActive, attached, session, windowIndex, windowName, passthrough] = out
    .replace(/\n$/, "")
    .split("\t");
  const clientsOut = tmux(["list-clients", "-t", session, "-F", "#{client_control_mode}"], opts) || "";
  const modes = clientsOut.split("\n").filter(Boolean);
  const controlClients = modes.filter((m) => m === "1").length;
  const normalClients = modes.length - controlClients;
  return {
    tty: tty && tty.startsWith("/dev/") ? tty : null,
    // Only a normal client's view counts. Under tmux -CC, iTerm draws the tabs and tmux's
    // active window need not follow the tab in front, so "seen" there would silently drop
    // the alert; iTerm (and agent-mac-ops' tab script) handle "already looking" instead.
    seen: paneActive === "1" && windowActive === "1" && Number(attached) > 0 && normalClients > 0,
    session,
    windowIndex,
    windowName,
    controlClients,
    normalClients,
    passthrough: passthrough === "on" || passthrough === "all",
  };
}

function cleanText(text, max) {
  return String(text ?? "")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, " ")
    .replace(/;/g, ",")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function formatOsc9(text) {
  return `\x1b]9;${cleanText(text, 240)}\x07`;
}

/**
 * The bytes to write to the pane tty so each attached client shows one notification.
 * Returns "" when no client can show it.
 */
export function alertSequence(ctx, text) {
  if (!ctx) return "";
  const raw = formatOsc9(text);
  let seq = "";
  if (ctx.controlClients > 0) seq += raw;
  // A wrapped copy also reaches control clients as raw bytes; send it only when
  // a normal client is attached and tmux will unwrap it for that client.
  if (ctx.normalClients > 0 && ctx.passthrough) seq += wrapTmuxPassthrough(raw);
  return seq;
}

/**
 * Show an iTerm notification for this pane. `force` skips the "already looking at it"
 * check (a permission prompt must always alert; a finished turn only when unseen).
 */
export function sendAlert(pane, text, { force = false, writer = appendFileSync, ...opts } = {}) {
  if (!pane) return { sent: false, reason: "not_in_tmux" };
  const ctx = paneContext(pane, opts);
  if (!ctx?.tty) return { sent: false, reason: "no_tty" };
  if (!force && ctx.seen) return { sent: false, reason: "seen" };
  const seq = alertSequence(ctx, `${ctx.windowName || ctx.session}: ${text}`);
  if (!seq) return { sent: false, reason: "no_client" };
  try {
    writer(ctx.tty, seq, "utf8");
    return { sent: true, tty: ctx.tty };
  } catch {
    return { sent: false, reason: "write_failed" };
  }
}

/**
 * "This session is waiting at a prompt" marker, so PostToolUse (every tool call) can
 * tell in one stat() whether there is anything to clear, in or out of tmux.
 */
export function blockedMarkerPath(sessionId, { env = process.env } = {}) {
  const id = String(sessionId ?? "").replace(/[^A-Za-z0-9_-]/g, "");
  if (!id) return null;
  return join(env.X_HARNESS_ALERTS_DIR || join(tmpdir(), "x-harness-blocked"), id);
}

export function setBlockedMarker(sessionId, blocked, opts = {}) {
  const path = blockedMarkerPath(sessionId, opts);
  if (!path) return;
  try {
    if (blocked) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      writeFileSync(path, String(Date.now()));
    } else {
      rmSync(path, { force: true });
    }
  } catch {
    // Fail-open
  }
}

export function hasBlockedMarker(sessionId, opts = {}) {
  const path = blockedMarkerPath(sessionId, opts);
  return Boolean(path && existsSync(path));
}

/** Short notification text for a Claude Code Notification payload. */
export function blockedAlertText(payload = {}) {
  const type = payload.notification_type;
  if (type === "elicitation_dialog" || type === "elicitation_url_dialog") return "needs your input";
  const msg = cleanText(payload.message, 120);
  return msg ? `needs you (${msg})` : "needs your permission";
}

/** Summary of agent panes across the server: { total, byState, needYou }. */
export function summarize(opts = {}) {
  const out = tmux(["list-panes", "-a", "-F", "#{@agent_state}"], opts);
  const byState = { blocked: 0, done: 0, working: 0, idle: 0 };
  let total = 0;
  for (const line of (out || "").split("\n")) {
    const s = line.trim();
    if (!(s in byState)) continue;
    byState[s]++;
    total++;
  }
  return { total, byState, needYou: byState.blocked + byState.done };
}
