/**
 * OSC 7501 (Program Status Protocol) emitter for x-harness.
 *
 * Emits standard OSC 7501 terminal escape sequences (`ESC ] 7501 ; state=... ST`)
 * consumed by Herdr (https://herdr.dev/), Ghostty, and other compliant terminals
 * to display live per-pane agent status (working / blocked / done / idle / error).
 *
 * Opt-out configuration (first explicit setting wins, default: enabled):
 *   1. Env var: `X_HARNESS_OSC_7501=0` (or `false` / `off` / `no`)
 *   2. Config file: `${XDG_CONFIG_HOME || ~/.config}/x-harness/config.json`
 *      (`{ "terminal": { "osc7501": false } }`)
 *
 * tmux passthrough:
 *   When `TMUX` is set, wraps the sequence in a tmux DCS passthrough envelope
 *   (`ESC P tmux; <doubled-ESC payload> ESC \`) so tmux 3.3+ with
 *   `set -g allow-passthrough on` (or `all` for unfocused panes) forwards it
 *   to the outer terminal.
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolveConfigPath } from "./context-tiers.mjs";

export const OSC_7501_STATES = new Set(["idle", "working", "blocked", "done", "error", "clear"]);
const VALID_KINDS = new Set(["permission", "question", "auth"]);

function parseBoolFlag(value) {
  if (value === undefined || value === null || value === "") return null;
  const s = String(value).trim().toLowerCase();
  if (s === "0" || s === "false" || s === "off" || s === "no") return false;
  if (s === "1" || s === "true" || s === "on" || s === "yes") return true;
  return null;
}

export function isOsc7501Enabled({ env = process.env, home = homedir() } = {}) {
  const envFlag = parseBoolFlag(env.X_HARNESS_OSC_7501);
  if (envFlag !== null) return envFlag;

  const cfgPath = resolveConfigPath({ env, home });
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (typeof parsed?.terminal?.osc7501 === "boolean") {
        return parsed.terminal.osc7501;
      }
    } catch {
      // Ignore malformed config; default to enabled
    }
  }
  return true;
}

export function mapAgentStateToOsc7501(agentState) {
  const s = String(agentState || "").trim().toLowerCase();
  if (s === "working" || s === "waiting_for_children") return { state: "working" };
  if (s === "needs_input" || s === "stuck" || s === "blocked") {
    return { state: "blocked", kind: "question" };
  }
  if (s === "done") return { state: "done" };
  if (s === "error") return { state: "error" };
  if (s === "clear") return { state: "clear" };
  return { state: "idle" };
}

function sanitizeApp(app) {
  if (!app) return null;
  const cleaned = String(app)
    .replace(/[^A-Za-z0-9_.,+/=-]/g, "-")
    .slice(0, 32);
  return cleaned || null;
}

function encodeBase64Truncated(text, maxBytes) {
  if (!text) return null;
  const buf = Buffer.from(String(text).replace(/\s+/g, " ").trim(), "utf8");
  if (!buf.length) return null;
  const sliced = buf.length > maxBytes ? buf.subarray(0, maxBytes) : buf;
  return sliced.toString("base64");
}

export function formatOsc7501({ state, kind, app, id, progress, title, msg } = {}) {
  if (!OSC_7501_STATES.has(state)) {
    throw new Error(`Invalid OSC 7501 state "${state}".`);
  }
  const fields = [`state=${state}`];
  if (state === "blocked" && kind && VALID_KINDS.has(kind)) {
    fields.push(`kind=${kind}`);
  }
  const cleanApp = sanitizeApp(app);
  if (cleanApp) fields.push(`app=${cleanApp}`);
  if (id) {
    const cleanId = String(id).replace(/[^A-Za-z0-9_./-]/g, "-").slice(0, 128);
    if (cleanId) fields.push(`id=${cleanId}`);
  }
  if (progress !== undefined && progress !== null && !Number.isNaN(Number(progress))) {
    const pct = Math.max(0, Math.min(100, Math.round(Number(progress))));
    fields.push(`progress=${pct}`);
  }
  const b64Title = encodeBase64Truncated(title, 192);
  if (b64Title) fields.push(`title=${b64Title}`);
  const b64Msg = encodeBase64Truncated(msg, 2048);
  if (b64Msg) fields.push(`msg=${b64Msg}`);

  return `\x1b]7501;${fields.join(":")}\x1b\\`;
}

export function wrapTmuxPassthrough(sequence) {
  return `\x1bPtmux;${String(sequence).replace(/\x1b/g, "\x1b\x1b")}\x1b\\`;
}

export function resolveTerminalTty({ env = process.env, runner = spawnSync } = {}) {
  if (env.X_HARNESS_OSC_7501_TTY) return env.X_HARNESS_OSC_7501_TTY;
  if (env.TMUX) {
    try {
      const args = ["display-message"];
      if (env.TMUX_PANE) args.push("-t", env.TMUX_PANE);
      args.push("-p", "#{pane_tty}");
      const res = runner("tmux", args, { encoding: "utf8", timeout: 400 });
      const tty = res.status === 0 ? String(res.stdout || "").trim() : "";
      if (tty && tty.startsWith("/dev/")) return tty;
    } catch {
      // Fall back to /dev/tty
    }
  }
  return "/dev/tty";
}

export function emitOsc7501(
  payload,
  { env = process.env, home = homedir(), ttyPath = null, writer = appendFileSync, runner = spawnSync } = {}
) {
  if (!isOsc7501Enabled({ env, home })) {
    return { emitted: false, reason: "disabled" };
  }
  const raw = formatOsc7501(payload);
  const inTmux = Boolean(env.TMUX);
  const usePassthrough = inTmux && parseBoolFlag(env.X_HARNESS_OSC_7501_PASSTHROUGH) !== false;
  const sequence = usePassthrough ? wrapTmuxPassthrough(raw) : raw;
  const target = ttyPath || resolveTerminalTty({ env, runner });

  try {
    writer(target, sequence, "utf8");
    return { emitted: true, target, passthrough: usePassthrough, sequence };
  } catch {
    // Non-fatal: hooks/MCP servers running without a controlling TTY fail open silently.
    return { emitted: false, reason: "tty_unavailable", target, passthrough: usePassthrough, sequence };
  }
}
