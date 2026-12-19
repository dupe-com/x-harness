/**
 * Unified terminal auto-wake transports for x-harness:
 *  - tmux         (Linux/macOS, via tmux send-keys + hook attention + pane verification)
 *  - iTerm2       (macOS, via AppleScript unique ID without focus stealing)
 *  - Ghostty      (macOS 1.3+, via AppleScript terminal ID without focus stealing)
 *  - Terminal.app (macOS, via AppleScript tab TTY without focus stealing)
 *  - VS Code      (cross-platform, via bundled zero-dep x-harness-wake extension + file queue)
 *
 * Every non-tmux transport shares the same safety model as tmux:
 *  1. Hook-driven `attention` gating (`blocked` and fresh `working` never nudge).
 *  2. Positive live foreground agent verification on the session's TTY via `ps -t`.
 *  3. Screen content safety checks (no modals, active spinners, or user drafts) where
 *     the terminal exposes visible contents (iTerm2, Terminal.app), and strict
 *     hook-confirmed idle (`idle`/`done`) where screen contents are unavailable
 *     (Ghostty, VS Code).
 *  4. Zero focus stealing (`activate` is never called) and zero AppleScript string
 *     interpolation (all dynamic inputs pass through `on run argv`).
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { platform as osPlatform } from "node:os";
import { join, resolve } from "node:path";
import { resolveDataDir } from "./db.mjs";
import {
  hasUserDraftInPane,
  isPaneIdleForNudge,
  isPaneSafeForHookIdleNudge,
  matchesHarnessProcessCommand,
  nudgeIdleTmuxPane,
  sleepSyncMs,
  stripAnsi,
  WORKING_HOOK_TRUST_MS,
} from "./workstream.mjs";

const SAFE_TTY_RE = /^\/dev\/[a-zA-Z0-9/_-]+$/;
const MODAL_OR_PROMPT_RE =
  /enter to select|do you want to (?:proceed|create|edit|run|delete|overwrite|allow|continue)|allow once|question \d+\/\d+/i;
const ACTIVE_GENERATING_RE =
  /esc to interrupt|esc to cancel|ctrl\+c to (?:cancel|interrupt)|thinking(?:\.\.\.|…)|running (?:tool|command)|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/i;

export const WAKE_SUCCESS_REASONS = new Set([
  "watcher",
  "tmux_nudged",
  "tmux_interrupted",
  "iterm2_nudged",
  "ghostty_nudged",
  "terminal_nudged",
  "vscode_nudged",
]);

export function resolveWakeQueueDir(dataDir = resolveDataDir()) {
  return join(dataDir, "wake-queue");
}

function normalizeTtyPath(tty) {
  const raw = String(tty || "").trim();
  if (!raw || raw === "?" || raw === "??" || raw === "-") return null;
  const full = raw.startsWith("/dev/") ? raw : `/dev/${raw}`;
  return SAFE_TTY_RE.test(full) ? full : null;
}

/**
 * Parse a typed `terminal_target` string (`iterm2:...`, `ghostty:...`, `terminal:...`, `vscode:...`).
 */
export function parseTerminalTarget(target) {
  if (!target || typeof target !== "string") return null;
  const trimmed = target.trim();
  const colon = trimmed.indexOf(":");
  if (colon <= 0) return null;
  const kind = trimmed.slice(0, colon).toLowerCase();
  const rest = trimmed.slice(colon + 1);
  if (!rest) return null;

  if (kind === "iterm2" || kind === "ghostty") {
    const pipe = rest.indexOf("|");
    const id = (pipe >= 0 ? rest.slice(0, pipe) : rest).trim();
    const tty = pipe >= 0 ? normalizeTtyPath(rest.slice(pipe + 1)) : null;
    if (!id) return null;
    return { kind, id, tty, shellPid: null, raw: trimmed };
  }
  if (kind === "terminal") {
    const tty = normalizeTtyPath(rest);
    if (!tty) return null;
    return { kind, id: tty, tty, shellPid: null, raw: trimmed };
  }
  if (kind === "vscode") {
    const pipe = rest.indexOf("|");
    const pidStr = (pipe >= 0 ? rest.slice(0, pipe) : rest).trim();
    const shellPid = Number.parseInt(pidStr, 10);
    const tty = pipe >= 0 ? normalizeTtyPath(rest.slice(pipe + 1)) : null;
    if (!Number.isInteger(shellPid) || shellPid <= 1) return null;
    return { kind, id: String(shellPid), tty, shellPid, raw: trimmed };
  }
  return null;
}

export function terminalKindLabel(terminalTarget) {
  return parseTerminalTarget(terminalTarget)?.kind ?? null;
}

/**
 * Walk `ps -eo pid=,ppid=,tty=` upward from `pid` to locate the controlling TTY and
 * the highest ancestor sharing that TTY (which is the terminal's root shell PID —
 * matching `vscode.Terminal.processId` in VS Code / Cursor integrated terminals).
 */
export function detectControllingTtyAndShellPid({ pid = process.pid, runner = spawnSync } = {}) {
  const startPid = Number(pid);
  if (!Number.isInteger(startPid) || startPid <= 1) return { tty: null, shellPid: null };
  try {
    const res = runner("ps", ["-eo", "pid=,ppid=,tty="], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (res.status !== 0 || !res.stdout) return { tty: null, shellPid: null };
    const procs = new Map();
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)$/);
      if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), tty: normalizeTtyPath(m[3]) });
    }
    let cur = startPid;
    let foundTty = null;
    let topShellPid = null;
    for (let depth = 0; depth < 16 && cur > 1; depth++) {
      const info = procs.get(cur);
      if (!info) break;
      if (!foundTty) {
        if (info.tty) {
          foundTty = info.tty;
          topShellPid = cur;
        }
      } else if (info.tty === foundTty) {
        topShellPid = cur;
      } else {
        break;
      }
      cur = info.ppid;
    }
    return { tty: foundTty, shellPid: topShellPid };
  } catch {
    return { tty: null, shellPid: null };
  }
}

const GHOSTTY_DETECT_SCRIPT = `
on run argv
  set targetCwd to item 1 of argv
  tell application "System Events"
    if not (exists process "Ghostty") then return ""
  end tell
  tell application "Ghostty"
    set matches to {}
    repeat with w in windows
      repeat with t in tabs of w
        repeat with term in terminals of t
          try
            if (working directory of term as text) is targetCwd then
              set end of matches to (id of term as text)
            end if
          end try
        end repeat
      end repeat
    end repeat
    if (count of matches) is 1 then
      return item 1 of matches
    end if
    try
      set focusedTerm to focused terminal of selected tab of front window
      if (working directory of focusedTerm as text) is targetCwd then
        return (id of focusedTerm as text)
      end if
    end try
  end tell
  return ""
end run
`;

function detectGhosttyTerminalId({ cwd, runner = spawnSync }) {
  if (!cwd) return null;
  try {
    const abs = resolve(cwd);
    const res = runner("osascript", ["-e", GHOSTTY_DETECT_SCRIPT, "--", abs], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (res.status !== 0) return null;
    const id = String(res.stdout || "").trim();
    return id || null;
  } catch {
    return null;
  }
}

/**
 * Detect a non-tmux native terminal wake target for the current process:
 *  - iTerm2:       `iterm2:<uniqueId>|<tty>`
 *  - VS Code:      `vscode:<shellPid>|<tty>`
 *  - Ghostty:      `ghostty:<terminalId>|<tty>`
 *  - Terminal.app: `terminal:<tty>`
 *
 * Returns `null` when inside tmux (handled by `tmux_target`) or unrecognized.
 */
export function detectTerminalTarget({
  env = process.env,
  cwd = process.cwd(),
  pid = process.pid,
  platform = osPlatform(),
  runner = spawnSync,
} = {}) {
  if (env.TMUX) return null;
  if (env.X_HARNESS_NO_TERMINAL_DISCOVERY === "1") return null;

  const termProgram = String(env.TERM_PROGRAM || "").trim().toLowerCase();

  // 1. iTerm2 (macOS)
  if (platform === "darwin" && (env.ITERM_SESSION_ID || termProgram === "iterm.app")) {
    const rawId = String(env.ITERM_SESSION_ID || "").trim();
    const guid = rawId.includes(":") ? rawId.slice(rawId.indexOf(":") + 1).trim() : rawId;
    if (guid) {
      const { tty } = detectControllingTtyAndShellPid({ pid, runner });
      return tty ? `iterm2:${guid}|${tty}` : `iterm2:${guid}`;
    }
  }

  // 2. VS Code / Cursor integrated terminal (cross-platform)
  if (termProgram === "vscode" || env.VSCODE_IPC_HOOK_CLI) {
    const { tty, shellPid } = detectControllingTtyAndShellPid({ pid, runner });
    if (shellPid) {
      return tty ? `vscode:${shellPid}|${tty}` : `vscode:${shellPid}`;
    }
  }

  // 3. Ghostty (macOS 1.3+ AppleScript)
  if (platform === "darwin" && termProgram === "ghostty") {
    if (env.X_HARNESS_NO_AUTO_WAKE !== "1") {
      const { tty } = detectControllingTtyAndShellPid({ pid, runner });
      const ghosttyId = detectGhosttyTerminalId({ cwd, runner });
      if (ghosttyId) {
        return tty ? `ghostty:${ghosttyId}|${tty}` : `ghostty:${ghosttyId}`;
      }
    }
  }

  // 4. Basic macOS Terminal.app
  if (
    platform === "darwin" &&
    (termProgram === "apple_terminal" || (env.TERM_SESSION_ID && !env.ITERM_SESSION_ID))
  ) {
    const { tty } = detectControllingTtyAndShellPid({ pid, runner });
    if (tty) {
      return `terminal:${tty}`;
    }
  }

  return null;
}

/**
 * Positively verify via `ps -t <tty>` that a live foreground (`+`, not `T`-stopped)
 * process matching `harness` owns the given TTY. If `pid` is present on that TTY,
 * also verify that `pid` is or descends from that foreground harness process.
 */
export function isTtyVerifiedForAgent({ harness, pid, tty, runner = spawnSync } = {}) {
  const normTty = normalizeTtyPath(tty);
  if (!normTty) return false;
  const shortTty = normTty.replace(/^\/dev\//, "");
  try {
    const res = runner("ps", ["-t", shortTty, "-o", "pid=,ppid=,stat=,args="], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (res.status !== 0 || !res.stdout) return false;
    const procs = new Map();
    const fgMatches = new Set();
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (!m) continue;
      const p = { pid: Number(m[1]), ppid: Number(m[2]), stat: m[3], args: m[4] };
      procs.set(p.pid, p);
      if (p.stat.includes("+") && !p.stat.includes("T") && matchesHarnessProcessCommand(harness, p.args)) {
        fgMatches.add(p.pid);
      }
    }
    if (fgMatches.size === 0) return false;

    // If the registered MCP pid lives on this TTY, confirm it belongs to the foreground agent.
    const agentPid = Number(pid);
    if (Number.isInteger(agentPid) && agentPid > 1 && procs.has(agentPid)) {
      let cur = agentPid;
      for (let depth = 0; depth < 16 && cur > 1; depth++) {
        if (fgMatches.has(cur)) return true;
        const info = procs.get(cur);
        if (!info) break;
        cur = info.ppid;
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const ITERM_INSPECT_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  tell application "System Events"
    if not (exists process "iTerm2") then return "NOT_RUNNING"
  end tell
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique ID of s as text) is targetId then
            set sessionTty to (tty of s as text)
            set sessionContents to (contents of s as text)
            return sessionTty & (ASCII character 30) & sessionContents
          end if
        end repeat
      end repeat
    end repeat
  end tell
  return "NOT_FOUND"
end run
`;

const ITERM_WRITE_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set msgText to item 2 of argv
  set delaySec to (item 3 of argv) as number
  tell application "iTerm2"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with s in sessions of t
          if (unique ID of s as text) is targetId then
            tell s to write text msgText newline no
            if delaySec > 0 then delay delaySec
            tell s to write text ""
            return "OK"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  return "NOT_FOUND"
end run
`;

function checkScreenSafety(contents, { hookConfirmedIdle }) {
  const safe = hookConfirmedIdle
    ? isPaneSafeForHookIdleNudge(contents, { paneVerified: true })
    : isPaneIdleForNudge(contents);
  if (safe) return { ok: true };
  const plainTail = contents
    .split(/\r?\n/)
    .slice(-18)
    .map((l) => stripAnsi(l).replace(/\s+$/g, ""))
    .join("\n");
  if (MODAL_OR_PROMPT_RE.test(plainTail)) return { ok: false, reason: "blocked_on_prompt" };
  if (hookConfirmedIdle && hasUserDraftInPane(contents)) return { ok: false, reason: "user_typing" };
  if (ACTIVE_GENERATING_RE.test(plainTail)) return { ok: false, reason: "busy_or_active" };
  return { ok: false, reason: "busy_or_active" };
}

function nudgeIterm2(
  parsed,
  nudgeText,
  { runner, enterDelayMs, hookConfirmedIdle, harness, pid, platform }
) {
  if (platform !== "darwin") return { nudged: false, reason: "unsupported_platform" };
  try {
    const inspect = runner("osascript", ["-e", ITERM_INSPECT_SCRIPT, "--", parsed.id], {
      encoding: "utf8",
      timeout: 2500,
    });
    if (inspect.status !== 0) return { nudged: false, reason: "iterm2_unavailable" };
    const out = String(inspect.stdout || "");
    const trimmed = out.trim();
    if (!trimmed || trimmed === "NOT_RUNNING" || trimmed === "NOT_FOUND") {
      return { nudged: false, reason: "terminal_not_found" };
    }
    const sep = out.indexOf("\x1e");
    const liveTty = sep >= 0 ? normalizeTtyPath(out.slice(0, sep)) : parsed.tty;
    const contents = sep >= 0 ? out.slice(sep + 1) : "";
    const effectiveTty = liveTty || parsed.tty;
    if (!isTtyVerifiedForAgent({ harness, pid, tty: effectiveTty, runner })) {
      return { nudged: false, reason: "pane_not_agent" };
    }
    const safety = checkScreenSafety(contents, { hookConfirmedIdle });
    if (!safety.ok) return { nudged: false, reason: safety.reason };

    const delaySec = Math.max(0, Number(enterDelayMs) || 0) / 1000;
    const write = runner(
      "osascript",
      ["-e", ITERM_WRITE_SCRIPT, "--", parsed.id, nudgeText, String(delaySec)],
      { encoding: "utf8", timeout: 3500 }
    );
    if (write.status !== 0 || String(write.stdout || "").trim() !== "OK") {
      return { nudged: false, reason: "send_failed" };
    }
    return { nudged: true, reason: "iterm2_nudged" };
  } catch {
    return { nudged: false, reason: "iterm2_error" };
  }
}

const TERMINAL_APP_INSPECT_SCRIPT = `
on run argv
  set targetTty to item 1 of argv
  tell application "System Events"
    if not (exists process "Terminal") then return "NOT_RUNNING"
  end tell
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if (tty of t as text) is targetTty then
          return (contents of t as text)
        end if
      end repeat
    end repeat
  end tell
  return "NOT_FOUND"
end run
`;

const TERMINAL_APP_WRITE_SCRIPT = `
on run argv
  set targetTty to item 1 of argv
  set msgText to item 2 of argv
  tell application "Terminal"
    repeat with w in windows
      repeat with t in tabs of w
        if (tty of t as text) is targetTty then
          do script msgText in t
          return "OK"
        end if
      end repeat
    end repeat
  end tell
  return "NOT_FOUND"
end run
`;

function nudgeTerminalApp(parsed, nudgeText, { runner, hookConfirmedIdle, harness, pid, platform }) {
  if (platform !== "darwin") return { nudged: false, reason: "unsupported_platform" };
  if (!isTtyVerifiedForAgent({ harness, pid, tty: parsed.tty, runner })) {
    return { nudged: false, reason: "pane_not_agent" };
  }
  try {
    const inspect = runner("osascript", ["-e", TERMINAL_APP_INSPECT_SCRIPT, "--", parsed.tty], {
      encoding: "utf8",
      timeout: 2500,
    });
    if (inspect.status !== 0) return { nudged: false, reason: "terminal_unavailable" };
    const contents = String(inspect.stdout || "");
    const trimmed = contents.trim();
    if (!trimmed || trimmed === "NOT_RUNNING" || trimmed === "NOT_FOUND") {
      return { nudged: false, reason: "terminal_not_found" };
    }
    const safety = checkScreenSafety(contents, { hookConfirmedIdle });
    if (!safety.ok) return { nudged: false, reason: safety.reason };

    const write = runner(
      "osascript",
      ["-e", TERMINAL_APP_WRITE_SCRIPT, "--", parsed.tty, nudgeText],
      { encoding: "utf8", timeout: 2500 }
    );
    if (write.status !== 0 || String(write.stdout || "").trim() !== "OK") {
      return { nudged: false, reason: "send_failed" };
    }
    return { nudged: true, reason: "terminal_nudged" };
  } catch {
    return { nudged: false, reason: "terminal_error" };
  }
}

const GHOSTTY_WRITE_SCRIPT = `
on run argv
  set targetId to item 1 of argv
  set msgText to item 2 of argv
  set delaySec to (item 3 of argv) as number
  tell application "System Events"
    if not (exists process "Ghostty") then return "NOT_RUNNING"
  end tell
  tell application "Ghostty"
    repeat with w in windows
      repeat with t in tabs of w
        repeat with term in terminals of t
          if (id of term as text) is targetId then
            input text msgText to term
            if delaySec > 0 then delay delaySec
            send key "enter" to term
            return "OK"
          end if
        end repeat
      end repeat
    end repeat
  end tell
  return "NOT_FOUND"
end run
`;

function nudgeGhostty(
  parsed,
  nudgeText,
  { runner, enterDelayMs, hookConfirmedIdle, harness, pid, platform }
) {
  if (platform !== "darwin") return { nudged: false, reason: "unsupported_platform" };
  // Ghostty AppleScript does not expose visible screen contents, so require hook-confirmed
  // idle/done AND a verified foreground agent process on the terminal's TTY.
  if (!hookConfirmedIdle) {
    return { nudged: false, reason: "busy_or_active" };
  }
  if (!parsed.tty || !isTtyVerifiedForAgent({ harness, pid, tty: parsed.tty, runner })) {
    return { nudged: false, reason: "pane_not_agent" };
  }
  try {
    const delaySec = Math.max(0, Number(enterDelayMs) || 0) / 1000;
    const write = runner(
      "osascript",
      ["-e", GHOSTTY_WRITE_SCRIPT, "--", parsed.id, nudgeText, String(delaySec)],
      { encoding: "utf8", timeout: 3500 }
    );
    if (write.status !== 0) return { nudged: false, reason: "ghostty_unavailable" };
    const out = String(write.stdout || "").trim();
    if (out === "NOT_RUNNING" || out === "NOT_FOUND") {
      return { nudged: false, reason: "terminal_not_found" };
    }
    if (out !== "OK") return { nudged: false, reason: "send_failed" };
    return { nudged: true, reason: "ghostty_nudged" };
  } catch {
    return { nudged: false, reason: "ghostty_error" };
  }
}

function pruneStaleWakeQueueFiles(queueDir, now) {
  try {
    for (const file of readdirSync(queueDir)) {
      if (!file.endsWith(".req.json") && !file.endsWith(".ack.json")) continue;
      const full = join(queueDir, file);
      try {
        const parsed = JSON.parse(readFileSync(full, "utf8"));
        const ts = Number(parsed?.createdAt || parsed?.ackedAt || 0);
        if (ts > 0 && now - ts > 30_000) {
          rmSync(full, { force: true });
        }
      } catch {
        // Ignore malformed/transient files
      }
    }
  } catch {
    // Non-fatal
  }
}

function nudgeVsCodeTerminal(
  parsed,
  nudgeText,
  {
    runner,
    enterDelayMs,
    hookConfirmedIdle,
    harness,
    pid,
    platform,
    dataDir = resolveDataDir(),
    ackTimeoutMs = 1500,
    ackPollMs = 50,
    now = Date.now(),
  }
) {
  // VS Code's terminal API does not expose visible screen contents, so require hook-confirmed
  // idle/done AND positive foreground agent verification on POSIX TTYs.
  if (!hookConfirmedIdle) {
    return { nudged: false, reason: "busy_or_active" };
  }
  if (platform !== "win32") {
    if (!parsed.tty || !isTtyVerifiedForAgent({ harness, pid, tty: parsed.tty, runner })) {
      return { nudged: false, reason: "pane_not_agent" };
    }
  }
  const queueDir = resolveWakeQueueDir(dataDir);
  try {
    mkdirSync(queueDir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(queueDir, 0o700);
    } catch {
      // Non-POSIX
    }
    pruneStaleWakeQueueFiles(queueDir, now);
    const reqId = `${now}-${randomBytes(4).toString("hex")}`;
    const tmpPath = join(queueDir, `.${reqId}.tmp`);
    const reqPath = join(queueDir, `${reqId}.req.json`);
    const ackPath = join(queueDir, `${reqId}.ack.json`);

    writeFileSync(
      tmpPath,
      JSON.stringify({
        id: reqId,
        shellPid: parsed.shellPid,
        text: nudgeText,
        enterDelayMs: Math.max(0, Number(enterDelayMs) || 0),
        createdAt: now,
      }),
      { encoding: "utf8", mode: 0o600 }
    );
    renameSync(tmpPath, reqPath);

    const deadline = Date.now() + Math.max(50, Number(ackTimeoutMs) || 1500);
    try {
      while (Date.now() < deadline) {
        if (existsSync(ackPath)) {
          try {
            const ack = JSON.parse(readFileSync(ackPath, "utf8"));
            if (ack?.ok) return { nudged: true, reason: "vscode_nudged" };
            return { nudged: false, reason: ack?.reason || "vscode_wake_failed" };
          } catch {
            // Writer still flushing; retry briefly
          }
        }
        sleepSyncMs(ackPollMs);
      }
      return { nudged: false, reason: "vscode_no_ext" };
    } finally {
      rmSync(reqPath, { force: true });
      rmSync(ackPath, { force: true });
    }
  } catch {
    return { nudged: false, reason: "vscode_error" };
  }
}

/**
 * Wake an idle recipient session across tmux, iTerm2, Ghostty, Terminal.app, or VS Code.
 */
export function nudgeTerminalTarget({
  tmuxTarget = null,
  terminalTarget = null,
  nudgeText = "Check x-harness inbox",
  runner = spawnSync,
  enterDelayMs = runner === spawnSync ? 350 : 0,
  allowInterrupt = false,
  attention = null,
  attentionAt = null,
  harness = null,
  pid = null,
  dataDir = resolveDataDir(),
  platform = osPlatform(),
  ackTimeoutMs = 1500,
  ackPollMs = 50,
  now = Date.now(),
} = {}) {
  if (tmuxTarget) {
    return nudgeIdleTmuxPane(tmuxTarget, nudgeText, {
      runner,
      enterDelayMs,
      allowInterrupt,
      attention,
      attentionAt,
      harness,
      pid,
      now,
    });
  }

  const parsed = parseTerminalTarget(terminalTarget);
  if (!parsed) return { nudged: false, reason: "no_terminal" };

  // Shared hook-driven attention gating across all non-tmux transports
  const cleanAttention = typeof attention === "string" ? attention.trim().toLowerCase() : null;
  if (cleanAttention === "blocked") {
    return { nudged: false, reason: allowInterrupt ? "unsafe_to_interrupt" : "blocked_on_prompt" };
  }
  const workingFresh =
    cleanAttention === "working" &&
    (!attentionAt || now - Number(attentionAt) < WORKING_HOOK_TRUST_MS);
  if (workingFresh) {
    return { nudged: false, reason: "busy_or_active" };
  }
  const hookConfirmedIdle = cleanAttention === "idle" || cleanAttention === "done";

  if (parsed.kind === "iterm2") {
    return nudgeIterm2(parsed, nudgeText, {
      runner,
      enterDelayMs,
      hookConfirmedIdle,
      harness,
      pid,
      platform,
    });
  }
  if (parsed.kind === "terminal") {
    return nudgeTerminalApp(parsed, nudgeText, {
      runner,
      hookConfirmedIdle,
      harness,
      pid,
      platform,
    });
  }
  if (parsed.kind === "ghostty") {
    return nudgeGhostty(parsed, nudgeText, {
      runner,
      enterDelayMs,
      hookConfirmedIdle,
      harness,
      pid,
      platform,
    });
  }
  if (parsed.kind === "vscode") {
    return nudgeVsCodeTerminal(parsed, nudgeText, {
      runner,
      enterDelayMs,
      hookConfirmedIdle,
      harness,
      pid,
      platform,
      dataDir,
      ackTimeoutMs,
      ackPollMs,
      now,
    });
  }
  return { nudged: false, reason: "no_terminal" };
}
