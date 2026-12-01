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
    const res = spawnSync("tmux", ["display-message", "-p", "#{session_name}:#{window_id}.#{pane_id}"], {
      encoding: "utf8",
      timeout: 800,
    });
    if (res.status === 0 && res.stdout.trim()) return res.stdout.trim();
  } catch {
    // tmux unavailable
  }
  return null;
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
