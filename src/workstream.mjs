/**
 * Workstream & git worktree helpers:
 *  - Auto-detects git common root and worktree folder across `.claude/worktrees/`,
 *    `branches/`, `.worktrees/`, or standard `git rev-parse`.
 *  - Infers workstream group (`<ws>-<task>`) and deterministic FNV-1a emoji
 *    (matching coordinator-mod's 24-emoji palette).
 *  - Computes "who owes whom a reply / nudge?" directly from SQLite message threads.
 */

import { spawnSync } from "node:child_process";
import { basename, dirname, resolve } from "node:path";

const WORKTREE_MARKERS = ["/.claude/worktrees/", "/.agents/worktrees/", "/.worktrees/", "/branches/"];

// One code point each, all drawn two columns wide so tabs/status lines never shift.
const WORKSTREAM_EMOJI = [
  "🍋",
  "🐙",
  "🦊",
  "🌵",
  "🍄",
  "🐝",
  "🦋",
  "🍉",
  "🌊",
  "🔥",
  "🍀",
  "🐳",
  "🦉",
  "🌙",
  "⭐",
  "🍒",
  "🐢",
  "🦄",
  "🌈",
  "🍩",
  "🎈",
  "🧊",
  "🌻",
  "🐧",
];

export const NUDGE_AFTER_MS = 15 * 60_000;

export function detectGitContext(cwd) {
  try {
    const res = spawnSync(
      "git",
      ["rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "--abbrev-ref", "HEAD"],
      { cwd, encoding: "utf8", timeout: 1500 }
    );
    if (res.status === 0 && res.stdout) {
      const lines = res.stdout.trim().split("\n");
      const topLevel = lines[0]?.trim() || null;
      const gitCommonDir = lines[1]?.trim() || null;
      const branch = lines[2]?.trim() || null;
      return { topLevel, gitCommonDir, branch };
    }
  } catch {
    // Not a git repo or git unavailable
  }
  return { topLevel: null, gitCommonDir: null, branch: null };
}

export function detectTmuxTarget() {
  if (!process.env.TMUX) return null;
  try {
    const args = ["display-message"];
    if (process.env.TMUX_PANE) args.push("-t", process.env.TMUX_PANE);
    args.push("-p", "#{session_name}:#{window_id}.#{pane_id}");
    const res = spawnSync("tmux", args, {
      encoding: "utf8",
      timeout: 800,
    });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  } catch {
    // tmux unavailable
  }
  return null;
}

export function extractTmuxPaneId(tmuxTarget) {
  if (!tmuxTarget || typeof tmuxTarget !== "string") return null;
  const m = /(%\d+)$/.exec(tmuxTarget.trim());
  return m ? m[1] : null;
}

const MODAL_OR_PROMPT_RE =
  /enter to select|do you want to (?:proceed|create|edit|run|delete|overwrite|allow|continue)|allow once|question \d+\/\d+/i;
const ACTIVE_GENERATING_RE =
  /esc to interrupt|esc to cancel|ctrl\+c to (?:cancel|interrupt)|thinking(?:\.\.\.|…)|running (?:tool|command)|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/i;
const GENERATING_RE = new RegExp(`${ACTIVE_GENERATING_RE.source}|thought for \\d`, "i");
const BUSY_OR_MODAL_RE = new RegExp(`${MODAL_OR_PROMPT_RE.source}|${GENERATING_RE.source}`, "i");
const DIVIDER_RE = /^[─━-]{10,}$/;
const EMPTY_PROMPT_RE = /^[❯>›][\s\u00a0]*$/;
const NON_EMPTY_PROMPT_RE = /^[│┃|]?\s*[❯>›]\s*\S/;

/**
 * Determine whether a non-idle pane is actively generating (safe to Escape-interrupt)
 * vs. showing a permission/selection modal or containing user-typed input text.
 */
export function isPaneSafeToInterrupt(capturedText) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const lines = capturedText.split(/\r?\n/).map((l) => l.replace(/\s+$/g, ""));
  const tail = lines.slice(-18);
  const tailJoined = tail.join("\n");
  if (MODAL_OR_PROMPT_RE.test(tailJoined)) return false;
  if (!GENERATING_RE.test(tailJoined)) return false;
  // Never interrupt if the user has typed text into a framed input box anywhere in the 18-line tail
  for (let i = tail.length - 1; i >= 1; i--) {
    if (DIVIDER_RE.test(tail[i - 1]) && NON_EMPTY_PROMPT_RE.test(tail[i])) {
      return false;
    }
  }
  // Also catch boxed `│ > text │` and dividerless `› text` prompts near the bottom
  const nonEmptyTail = tail.filter((l) => l.trim().length > 0).slice(-6);
  for (const line of nonEmptyTail) {
    if (NON_EMPTY_PROMPT_RE.test(line.trim())) {
      return false;
    }
  }
  return true;
}

/**
 * Determine from `tmux capture-pane -p` text whether an agent TUI pane is sitting
 * idle at an empty input prompt (safe to nudge) vs. busy, in a modal dialog, or
 * has user-typed text in the input box.
 */
export function isPaneIdleForNudge(capturedText) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const lines = capturedText.split(/\r?\n/).map((l) => l.replace(/\s+$/g, ""));
  const tail = lines.slice(-18);
  const tailJoined = tail.join("\n");
  if (BUSY_OR_MODAL_RE.test(tailJoined)) return false;

  // 1. Framed TUI input box (Claude Code `❯`, Antigravity `>`, Codex `›` between horizontal rules)
  for (let i = tail.length - 1; i >= 1; i--) {
    if (DIVIDER_RE.test(tail[i - 1]) && EMPTY_PROMPT_RE.test(tail[i])) {
      // Ensure the line immediately after (if present) isn't continuation text typed by the user
      const next = tail[i + 1] ?? "";
      if (!next || DIVIDER_RE.test(next)) return true;
      return false;
    }
  }

  // 2. Plain/unframed bottom prompt line (e.g. minimalist CLI prompt at the very end)
  const nonEmpty = tail.filter((l) => l.length > 0);
  const last = nonEmpty[nonEmpty.length - 1] ?? "";
  return EMPTY_PROMPT_RE.test(last);
}

/**
 * Safely wake an idle recipient pane in tmux by sending a literal wake prompt
 * only when the pane is not in copy-mode and is sitting at an empty idle prompt.
 */
function sleepSyncMs(ms) {
  if (!ms || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    // Fallback if SharedArrayBuffer is unavailable
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // spin briefly
    }
  }
}

/**
 * Determine whether the input box is idle and empty after an Escape interrupt:
 * - Blocks on any modal/permission dialog.
 * - Blocks if active generation (e.g. "✻ Thinking… (esc to interrupt)", spinners)
 *   appears in the 3 lines immediately above the prompt's top divider OR below the prompt.
 * - Allows historical completed lines like "✻ Thought for 4s" above the divider.
 */
export function isInputBoxIdle(capturedText) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const lines = capturedText.split(/\r?\n/).map((l) => l.replace(/\s+$/g, ""));
  const tail = lines.slice(-18);
  if (MODAL_OR_PROMPT_RE.test(tail.join("\n"))) return false;

  // 1. Framed TUI input box: check from the last divider containing a prompt
  for (let i = tail.length - 1; i >= 1; i--) {
    if (DIVIDER_RE.test(tail[i - 1])) {
      if (!EMPTY_PROMPT_RE.test(tail[i])) {
        if (NON_EMPTY_PROMPT_RE.test(tail[i])) return false;
        continue;
      }
      const justAbove = tail.slice(Math.max(0, i - 4), i - 1);
      if (ACTIVE_GENERATING_RE.test(justAbove.join("\n"))) return false;
      const afterPrompt = tail.slice(i + 1);
      const next = afterPrompt[0] ?? "";
      if (next && !DIVIDER_RE.test(next)) return false;
      if (ACTIVE_GENERATING_RE.test(afterPrompt.join("\n"))) return false;
      return true;
    }
  }

  // 2. Plain/unframed bottom prompt line
  const nonEmpty = tail.filter((l) => l.length > 0);
  const last = nonEmpty[nonEmpty.length - 1] ?? "";
  if (!EMPTY_PROMPT_RE.test(last)) return false;
  const justAbove = nonEmpty.slice(Math.max(0, nonEmpty.length - 4), nonEmpty.length - 1);
  if (ACTIVE_GENERATING_RE.test(justAbove.join("\n"))) return false;
  return true;
}

export function nudgeIdleTmuxPane(
  tmuxTarget,
  nudgeText = "Check x-harness inbox",
  {
    runner = spawnSync,
    enterDelayMs = runner === spawnSync ? 120 : 0,
    allowInterrupt = false,
    interruptPollAttempts = 5,
    interruptPollMs = runner === spawnSync ? 200 : 0,
  } = {}
) {
  const paneId = extractTmuxPaneId(tmuxTarget);
  if (!paneId) return { nudged: false, reason: "invalid_target" };

  try {
    const modeRes = runner("tmux", ["display-message", "-t", paneId, "-p", "#{pane_in_mode}"], {
      encoding: "utf8",
      timeout: 800,
    });
    if (modeRes.status !== 0) return { nudged: false, reason: "tmux_unavailable" };
    if (String(modeRes.stdout || "").trim() === "1") {
      return { nudged: false, reason: "pane_in_mode" };
    }

    const capRes = runner("tmux", ["capture-pane", "-p", "-t", paneId, "-S", "-20"], {
      encoding: "utf8",
      timeout: 800,
    });
    if (capRes.status !== 0) return { nudged: false, reason: "capture_failed" };
    const captured = capRes.stdout || "";
    const idle = isPaneIdleForNudge(captured);
    if (!idle) {
      if (!allowInterrupt) {
        return { nudged: false, reason: "busy_or_active" };
      }
      if (!isPaneSafeToInterrupt(captured)) {
        return { nudged: false, reason: "unsafe_to_interrupt" };
      }
      // Explicit interrupt mode: send Escape once to step out of active generation,
      // then poll capture-pane up to ~1s until the input box is confirmed idle and empty.
      const escRes = runner("tmux", ["send-keys", "-t", paneId, "Escape"], {
        encoding: "utf8",
        timeout: 800,
      });
      if (escRes.status !== 0) return { nudged: false, reason: "interrupt_failed" };
      let idleAfterEsc = false;
      const attempts = Math.max(1, Number(interruptPollAttempts) || 5);
      for (let attempt = 0; attempt < attempts; attempt++) {
        sleepSyncMs(attempt === 0 ? Math.max(enterDelayMs, interruptPollMs) : interruptPollMs);
        const postEscCap = runner("tmux", ["capture-pane", "-p", "-t", paneId, "-S", "-20"], {
          encoding: "utf8",
          timeout: 800,
        });
        if (postEscCap.status === 0 && isInputBoxIdle(postEscCap.stdout || "")) {
          idleAfterEsc = true;
          break;
        }
      }
      if (!idleAfterEsc) {
        return { nudged: false, reason: "interrupt_not_idle" };
      }
    }

    const sendText = runner("tmux", ["send-keys", "-t", paneId, "-l", nudgeText], {
      encoding: "utf8",
      timeout: 800,
    });
    if (sendText.status !== 0) return { nudged: false, reason: "send_failed" };

    // Give Ink/BubbleTea/TUI input buffers (e.g. agy, Claude Code) a moment to flush
    // the literal text before Enter submits it, preventing queued-but-unsubmitted prompts.
    sleepSyncMs(enterDelayMs);

    const sendEnter = runner("tmux", ["send-keys", "-t", paneId, "Enter"], {
      encoding: "utf8",
      timeout: 800,
    });
    if (sendEnter.status !== 0) return { nudged: false, reason: "enter_failed" };

    return { nudged: true, reason: idle ? "tmux_nudged" : "tmux_interrupted", pane_id: paneId };
  } catch {
    return { nudged: false, reason: "tmux_error" };
  }
}

function findWorktreeMarker(cwd) {
  const norm = String(cwd || "").replace(/\\/g, "/");
  for (const m of WORKTREE_MARKERS) {
    const at = norm.indexOf(m);
    if (at >= 0) return { norm, at, len: m.length };
  }
  return null;
}

export function worktreeFolderOf(cwd) {
  const m = findWorktreeMarker(cwd);
  if (m) {
    return m.norm.slice(m.at + m.len).split("/")[0] || basename(cwd);
  }
  return basename(resolve(cwd || "."));
}

export function worktreeRootOf(cwd, gitCommonDir = null) {
  const m = findWorktreeMarker(cwd);
  if (m) return m.norm.slice(0, m.at);
  if (gitCommonDir) {
    // Common dir is `<root>/.git` or bare repo root
    return basename(gitCommonDir) === ".git" ? dirname(gitCommonDir) : gitCommonDir;
  }
  return resolve(cwd || ".");
}

export function canBeWorkstream(name) {
  return /^[a-zA-Z0-9_.]+$/.test(name) && name !== "all" && name !== "main" && name !== "master";
}

/**
 * Infer workstream name from a worktree folder (`<ws>-<task>` -> `<ws>`).
 * Returns null if not inside a worktree layout or if folder has no dash.
 */
export function inferWorkstream(cwd) {
  const m = findWorktreeMarker(cwd);
  if (!m) return null;
  const folder = worktreeFolderOf(cwd);
  if (folder === "orchestrator") return "orchestrator";
  const match = /^([A-Za-z0-9_.]+)-./.exec(folder);
  const ws = match?.[1]?.toLowerCase() ?? null;
  return ws && canBeWorkstream(ws) ? ws : null;
}

export function inferRole(cwd) {
  const folder = worktreeFolderOf(cwd).toLowerCase();
  if (folder === "orchestrator" || folder.endsWith("-orch")) return "orchestrator";
  if (folder.endsWith("-coord") || folder === "coordinator") return "coordinator";
  if (findWorktreeMarker(cwd) && inferWorkstream(cwd)) return "builder";
  return "solo";
}

// FNV-1a hash matching coordinator-mod so every harness agrees on the exact emoji.
export function workstreamEmoji(name) {
  if (!name) return "◆";
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h = Math.imul(h ^ name.charCodeAt(i), 0x01000193) >>> 0;
  }
  return WORKSTREAM_EMOJI[h % WORKSTREAM_EMOJI.length] ?? "◆";
}

/**
 * Compute who owes whom a reply between `viewerName` (e.g. coordinator) and `peerName` (e.g. builder).
 */
export function computeWaitingStatus(db, viewerName, peerName, peerLastSeenAt, peerState, now = Date.now()) {
  const lastIn =
    db.get(
      "SELECT MAX(created_at) AS ts FROM messages WHERE from_name = ? AND to_name = ?",
      peerName,
      viewerName
    )?.ts ?? 0;
  const lastOut =
    db.get(
      "SELECT MAX(created_at) AS ts FROM messages WHERE from_name = ? AND to_name = ?",
      viewerName,
      peerName
    )?.ts ?? 0;

  if (!lastIn && !lastOut) {
    return { tone: "none", text: "no messages yet", last_in: null, last_out: null };
  }
  if (lastIn > lastOut) {
    return { tone: "owe", text: "you owe a reply", last_in: lastIn, last_out: lastOut || null };
  }
  const idleSince = Math.max(lastOut, Number(peerLastSeenAt) || 0);
  if (peerState !== "working" && now - idleSince > NUDGE_AFTER_MS) {
    return { tone: "nudge", text: "idle since your last message — nudge?", last_in: lastIn || null, last_out: lastOut };
  }
  return { tone: "wait", text: "waiting on them", last_in: lastIn || null, last_out: lastOut };
}

export const STATUS_BUCKET_ORDER = ["needs_you", "done", "working", "idle"];

export const STATUS_BUCKET_LABELS = {
  needs_you: "Needs you",
  done: "Done",
  working: "Working",
  idle: "Idle",
};

/**
 * Map a live agent row to one of the four human-scan buckets in stable order:
 * `needs_you` -> `done` -> `working` -> `idle`.
 */
export function bucketForAgent(agent) {
  const state = String(agent?.state || "").toLowerCase();
  if (
    state === "needs_input" ||
    state === "stuck" ||
    state === "blocked" ||
    Number(agent?.unread_count || 0) > 0
  ) {
    return "needs_you";
  }
  if (state === "done") return "done";
  if (state === "working" || state === "waiting_for_children") return "working";
  return "idle";
}

export function groupAgentsByBucket(agents = []) {
  const buckets = { needs_you: [], done: [], working: [], idle: [] };
  for (const a of agents) {
    buckets[bucketForAgent(a)].push(a);
  }
  return buckets;
}
