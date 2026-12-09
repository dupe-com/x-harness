/**
 * Turns on agy's Remote Control for a session running in a tmux pane.
 *
 * agy 1.5.25 has a `--remote-control` launch flag, but with it the first prompt (`-i`) is dropped
 * in about a third of starts. Typing `/remote-control` into the pane once agy shows the prompt
 * does not lose it: agy runs the command at once, even mid-turn.
 */
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/x-harness.mjs", import.meta.url));

/** X_HARNESS_AGY_REMOTE_CONTROL=0 (or false/off/no) turns it off; anything else leaves it on. */
export function agyRemoteControlEnabled(env = process.env) {
  const v = String(env.X_HARNESS_AGY_REMOTE_CONTROL ?? "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(v);
}

/** Text that shows agy has taken the prompt: the start of its first non-empty line. */
export function promptMarker(prompt) {
  const line = String(prompt ?? "")
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  return line ? line.slice(0, 30) : "";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until the pane shows `waitFor`, then type `/remote-control` and Enter. Gives up after
 * timeoutMs without typing anything, so a pane stuck on a dialog never gets stray keys.
 */
export async function enableWhenPromptShows({ pane, waitFor, timeoutMs = 120_000, pollMs = 500, runner = spawnSync }) {
  if (!pane || !waitFor) return { ok: false, reason: "missing pane or marker" };
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const cap = runner("tmux", ["capture-pane", "-p", "-J", "-t", pane, "-S", "-300"], { encoding: "utf8" });
    if (cap.status !== 0) return { ok: false, reason: "pane gone" };
    // agy echoes a taken prompt as "> <prompt>"; the bare text may already be on screen as the
    // command someone typed to start the session.
    if (String(cap.stdout).includes(`> ${waitFor}`)) {
      await sleep(1000);
      runner("tmux", ["send-keys", "-t", pane, "-l", "/remote-control"]);
      await sleep(300);
      runner("tmux", ["send-keys", "-t", pane, "Enter"]);
      return { ok: true };
    }
    await sleep(pollMs);
  }
  return { ok: false, reason: "timed out" };
}

/** Start the waiter in the background so the launcher can return or exec right away. */
export function spawnRemoteControlWaiter({ pane, waitFor }) {
  if (!pane || !waitFor) return false;
  // The marker goes in the env: x-harness's flag parser reads a value starting with "--" as missing.
  const child = spawn(process.execPath, [BIN, "agy-remote-control", "--pane", pane], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, X_HARNESS_AGY_RC_WAIT_FOR: waitFor },
  });
  child.unref();
  return true;
}
