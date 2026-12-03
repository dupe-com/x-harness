/**
 * Shared context-window warning thresholds used by both `x-harness statusline`
 * (`src/statusline.mjs`) and the Claude Code `context-coach` mod (`mods/context-coach/`).
 *
 * Override order (first valid positive integer wins):
 *   1. Env vars: `X_HARNESS_CONTEXT_YELLOW` / `X_HARNESS_CONTEXT_RED`
 *   2. Config file: `${XDG_CONFIG_HOME || ~/.config}/x-harness/config.json`
 *      (`{ "context": { "yellow": 200000, "red": 300000 } }`)
 *   3. Defaults: 200_000 (yellow), 300_000 (red)
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CONTEXT_YELLOW_TOKENS = 200_000;
export const DEFAULT_CONTEXT_RED_TOKENS = 300_000;

function positiveInt(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
}

export function resolveConfigPath({ env = process.env, home = homedir() } = {}) {
  const base = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(base, "x-harness", "config.json");
}

export function resolveContextThresholds({ env = process.env, home = homedir() } = {}) {
  let fileYellow = null;
  let fileRed = null;
  const cfgPath = resolveConfigPath({ env, home });
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
      fileYellow = positiveInt(parsed?.context?.yellow);
      fileRed = positiveInt(parsed?.context?.red);
    } catch {
      // Ignore malformed config; fall back to defaults
    }
  }

  const yellow =
    positiveInt(env.X_HARNESS_CONTEXT_YELLOW) ??
    fileYellow ??
    DEFAULT_CONTEXT_YELLOW_TOKENS;
  const rawRed =
    positiveInt(env.X_HARNESS_CONTEXT_RED) ??
    fileRed ??
    DEFAULT_CONTEXT_RED_TOKENS;
  const red = rawRed > yellow ? rawRed : Math.max(yellow + 50_000, DEFAULT_CONTEXT_RED_TOKENS);

  return { yellow, red };
}

export function contextTierFor(tokens, thresholds = resolveContextThresholds()) {
  const n = Number(tokens || 0);
  if (n >= thresholds.red) return "red";
  if (n >= thresholds.yellow) return "yellow";
  return "green";
}
