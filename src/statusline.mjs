/**
 * Cross-harness terminal status line (`x-harness statusline`) for Antigravity (agy)
 * and Claude Code — zero external dependencies (no jq/awk required).
 *
 * Layout:
 *   Line 1: CTX % · tokens | Model · effort | ⚡N subagents | Session #id | 💬 N unread
 *   Line 2: ⎇ branch | PR #... | ~/path
 *   Line 3: 📌 pinned note (optional, shared with ~/.claude/notes/by-dir/)
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { contextTierFor, resolveContextThresholds } from "./context-tiers.mjs";
import { formatSitrepStatusLines } from "./sitrep.mjs";

const RESET = "\x1b[0m";
const DIM = "\x1b[2m";
const CYAN_BOLD = "\x1b[1;36m";
const YELLOW_BOLD = "\x1b[1;33m";
const RED_BOLD = "\x1b[1;31m";
const MAGENTA_BOLD = "\x1b[1;35m";
const BLUE_BOLD = "\x1b[1;34m";
const GREEN_BOLD = "\x1b[1;32m";
const CYAN = "\x1b[36m";
const PURPLE_BOLD = "\x1b[1;38;5;141m";
const PURPLE_DIM = "\x1b[2;38;5;141m";
const NOTE_BADGE = "\x1b[1;30;103m";

function getGitInfo(cwd) {
  if (!cwd || !existsSync(cwd)) return {};
  try {
    const res = spawnSync(
      "git",
      ["-C", cwd, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir", "HEAD", "--abbrev-ref", "HEAD"],
      { encoding: "utf8", timeout: 500 }
    );
    if (res.status !== 0 || !res.stdout) return {};
    const lines = res.stdout.trim().split("\n");
    const repoRoot = lines[0]?.trim() || "";
    const gitCommon = lines[1]?.trim() || "";
    const headSha = lines[2]?.trim() || "";
    const rawBranch = lines[3]?.trim() || "";
    const branch = rawBranch === "HEAD" ? "" : rawBranch;
    return { repoRoot, gitCommon, headSha, branch };
  } catch {
    return {};
  }
}

function prCachePath(repoRoot, branch, home) {
  const cfg = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const key = createHash("sha256").update(`${repoRoot}@${branch}`).digest("hex").slice(0, 16);
  return {
    dir: join(cfg, "pr-cache"),
    file: join(cfg, "pr-cache", `xh-${key}`),
  };
}

function readPrBadge({ repoRoot, gitCommon, headSha, branch, home, refresh = true }) {
  if (!branch || !repoRoot || branch === "main" || branch === "master") return null;
  const { dir, file } = prCachePath(repoRoot, branch, home);

  let prNum = "";
  let prState = "";
  let prHead = "";
  let mtimeMs = 0;

  if (existsSync(file)) {
    try {
      const st = statSync(file);
      mtimeMs = st.mtimeMs;
      const parts = readFileSync(file, "utf8").trim().split(/\s+/);
      prNum = parts[0] || "";
      prState = parts[1] || "";
      prHead = parts[2] || "";
    } catch {
      // Ignore corrupt cache
    }
  }

  let staleMerge = false;
  if (prState === "merged" && headSha && prHead && prHead !== headSha) {
    prNum = "";
    prState = "";
    staleMerge = true;
  }

  const ttlMs = prState === "merged" ? 1800_000 : 120_000;
  if (refresh && (staleMerge || Date.now() - mtimeMs >= ttlMs)) {
    try {
      mkdirSync(dir, { recursive: true });
      const lockFile = `${file}.lock`;
      let locked = false;
      if (existsSync(lockFile)) {
        try {
          const lockAge = Date.now() - statSync(lockFile).mtimeMs;
          locked = lockAge < 60_000;
        } catch {
          locked = false;
        }
      }
      if (!locked) {
        writeFileSync(lockFile, String(process.pid), "utf8");
        const script = `
          const { spawnSync } = require("node:child_process");
          const { writeFileSync, renameSync, rmSync } = require("node:fs");
          const [repoRoot, branch, headSha, cacheFile, lockFile] = process.argv.slice(1);
          try {
            const r = spawnSync("gh", ["pr", "list", "--head", branch, "--state", "all", "--limit", "1", "--json", "number,state,isDraft,reviewDecision,headRefOid"], { cwd: repoRoot, encoding: "utf8", timeout: 8000 });
            if (r.status === 0 && r.stdout.trim()) {
              const arr = JSON.parse(r.stdout);
              const pr = arr.find((p) => p.state !== "CLOSED");
              if (pr) {
                const st = pr.state === "MERGED" ? "merged" : pr.isDraft ? "draft" : pr.reviewDecision === "APPROVED" ? "approved" : pr.reviewDecision === "CHANGES_REQUESTED" ? "changes_requested" : "pending";
                writeFileSync(cacheFile + ".tmp", pr.number + " " + st + " " + (headSha || pr.headRefOid || "") + "\\n");
                renameSync(cacheFile + ".tmp", cacheFile);
              } else {
                writeFileSync(cacheFile, "");
              }
            } else {
              writeFileSync(cacheFile, "");
            }
          } catch {} finally {
            try { rmSync(lockFile, { force: true }); } catch {}
          }
        `;
        const child = spawn(process.execPath, ["-e", script, repoRoot, branch, headSha, file, lockFile], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
      }
    } catch {
      // Non-fatal
    }
  }

  if (!prNum) return null;
  if (prState === "merged") {
    if (gitCommon && existsSync(join(gitCommon, "dupe-shipped", prNum))) {
      return `${PURPLE_DIM}PR #${prNum} shipped${RESET}`;
    }
    return `${PURPLE_BOLD}PR #${prNum} merged · /post-merge${RESET}`;
  }
  if (prState === "approved") return `${GREEN_BOLD}PR #${prNum} ✓${RESET}`;
  if (prState === "changes_requested") return `${RED_BOLD}PR #${prNum} ±${RESET}`;
  return `${DIM}PR #${prNum}${RESET}`;
}

function readPinnedNote(noteDir, home) {
  if (!noteDir) return null;
  const cfg = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const key = noteDir.replace(/\//g, "%").replace(/[^A-Za-z0-9._%+-]/g, "_");
  const noteFile = join(cfg, "notes", "by-dir", `${key}.txt`);
  if (!existsSync(noteFile)) return null;
  try {
    const text = readFileSync(noteFile, "utf8")
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 120);
    return text || null;
  } catch {
    return null;
  }
}

export function saveRateLimits(rateLimits, home = homedir()) {
  if (!rateLimits || typeof rateLimits !== "object") return null;
  const cfg = process.env.CLAUDE_CONFIG_DIR || join(home, ".claude");
  const file = join(cfg, "rate-limits.json");
  let oldLimits = {};
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (parsed && typeof parsed.rate_limits === "object") {
        oldLimits = parsed.rate_limits;
      }
    } catch {
      // ignore corrupt file
    }
  }
  const merged = {};
  const keys = new Set([...Object.keys(oldLimits), ...Object.keys(rateLimits)]);
  for (const k of keys) {
    const o = oldLimits[k];
    const n = rateLimits[k];
    const candidates = [o, n].filter((v) => v && typeof v === "object");
    if (!candidates.length) {
      merged[k] = n;
    } else if (candidates.length === 1) {
      merged[k] = candidates[0];
    } else {
      const oReset = Number(o.resets_at || 0);
      const nReset = Number(n.resets_at || 0);
      const oPct = Number(o.used_percentage || 0);
      const nPct = Number(n.used_percentage || 0);
      merged[k] = nReset > oReset || (nReset === oReset && nPct >= oPct) ? n : o;
    }
  }
  const out = { saved_at: Math.floor(Date.now() / 1000), rate_limits: merged };
  try {
    mkdirSync(cfg, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(out)}\n`, "utf8");
    renameSync(tmp, file);
  } catch {
    // non-fatal
  }
  return merged;
}

function formatRateLimitBadge(rateLimits) {
  if (!rateLimits || typeof rateLimits !== "object") return null;
  const parts = [];
  const five = rateLimits.five_hour?.used_percentage;
  if (five !== undefined && five !== null && !Number.isNaN(Number(five))) {
    const pct = Math.round(Number(five));
    const color = pct >= 85 ? RED_BOLD : pct >= 60 ? YELLOW_BOLD : DIM;
    parts.push(`${color}5h:${pct}%${RESET}`);
  }
  const seven = rateLimits.seven_day?.used_percentage;
  if (seven !== undefined && seven !== null && !Number.isNaN(Number(seven)) && Number(seven) >= 50) {
    const pct = Math.round(Number(seven));
    const color = pct >= 85 ? RED_BOLD : YELLOW_BOLD;
    parts.push(`${color}7d:${pct}%${RESET}`);
  }
  return parts.length ? parts.join(" ") : null;
}

export function formatStatusLine(
  payload = {},
  {
    home = homedir(),
    gitInfo = null,
    prBadge = undefined,
    pinnedNote = undefined,
    unreadCount = 0,
    persistRateLimits = true,
    includeSitrep = false,
    binPath = null,
  } = {}
) {
  const cwd = String(
    payload.cwd ||
      payload.workspace?.current_dir ||
      (Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : "") ||
      ""
  );
  const model = String(payload.model?.display_name || payload.modelName || "");
  const effort = String(payload.model?.effort || payload.effort?.level || "");
  const usedPct = payload.context_window?.used_percentage;
  const totalTokensRaw =
    payload.context_window?.total_input_tokens ?? payload.context_window?.current_usage?.input_tokens;
  const sessionId = String(payload.session_id || payload.conversation_id || "");
  const sessionNameRaw = String(payload.session_name || payload.title || payload.conversation_title || "");
  const runningSubagents = Array.isArray(payload.subagents)
    ? payload.subagents.filter((s) => s && s.status === "running").length
    : 0;

  const git = gitInfo ?? getGitInfo(cwd);

  // --- Line 1: Context + Model + Active Subagents + Session + Unread ---
  const line1 = [];

  if (usedPct !== null && usedPct !== undefined && !Number.isNaN(Number(usedPct))) {
    const usedInt = Math.round(Number(usedPct));
    const totalInt =
      totalTokensRaw !== null && totalTokensRaw !== undefined && !Number.isNaN(Number(totalTokensRaw))
        ? Math.floor(Number(totalTokensRaw))
        : null;
    const tokensStr =
      totalInt === null ? "?" : totalInt >= 1000 ? `${(totalInt / 1000).toFixed(1)}K` : String(totalInt);
    const thresholds = resolveContextThresholds({ home });
    const ctxTier = totalInt !== null ? contextTierFor(totalInt, thresholds) : "green";
    const color = ctxTier === "red" ? RED_BOLD : ctxTier === "yellow" ? YELLOW_BOLD : CYAN_BOLD;
    line1.push(`${color}CTX ${usedInt}% · ${tokensStr}${RESET}`);
  }

  if (payload.rate_limits && typeof payload.rate_limits === "object") {
    const limits = persistRateLimits ? saveRateLimits(payload.rate_limits, home) : payload.rate_limits;
    const rlBadge = formatRateLimitBadge(limits || payload.rate_limits);
    if (rlBadge) line1.push(rlBadge);
  }

  if (model) {
    const hasEffort = effort && !model.toLowerCase().includes(effort.toLowerCase());
    line1.push(`${MAGENTA_BOLD}${hasEffort ? `${model} · ${effort}` : model}${RESET}`);
  }

  if (runningSubagents > 0) {
    const label = runningSubagents === 1 ? "subagent" : "subagents";
    line1.push(`${BLUE_BOLD}⚡${runningSubagents} ${label}${RESET}`);
  }

  let sName = sessionNameRaw.replace(/\s+/g, " ").trim();
  if (sName.length > 28) sName = `${sName.slice(0, 27)}…`;
  const shortId = sessionId ? sessionId.slice(0, 8) : "";
  if (sName && shortId) {
    line1.push(`${CYAN}${sName}${RESET} ${DIM}#${shortId}${RESET}`);
  } else if (sName) {
    line1.push(`${CYAN}${sName}${RESET}`);
  } else if (shortId) {
    line1.push(`${DIM}#${shortId}${RESET}`);
  }

  if (unreadCount > 0) {
    line1.push(`${YELLOW_BOLD}💬 ${unreadCount} unread${RESET}`);
  }

  // --- Line 2: Git branch + PR badge + Working directory ---
  const line2 = [];
  if (git.branch) {
    line2.push(`${GREEN_BOLD}⎇ ${git.branch}${RESET}`);
  }

  const resolvedPr =
    prBadge !== undefined
      ? prBadge
      : readPrBadge({
          repoRoot: git.repoRoot,
          gitCommon: git.gitCommon,
          headSha: git.headSha,
          branch: git.branch,
          home,
        });
  if (resolvedPr) line2.push(resolvedPr);

  if (cwd) {
    const cwdDisp = cwd.startsWith(home) ? `~${cwd.slice(home.length)}` : cwd;
    line2.push(`${DIM}${cwdDisp}${RESET}`);
  }

  const rows = [];
  if (line1.length > 0) rows.push(line1.join(" | "));
  if (line2.length > 0) rows.push(line2.join(" | "));

  // --- Line 3 (optional): Pinned note ---
  const note = pinnedNote !== undefined ? pinnedNote : readPinnedNote(git.repoRoot || cwd, home);
  if (note) {
    rows.push(`${NOTE_BADGE} 📌 ${note} ${RESET}`);
  }

  // --- Lines 4-5 (optional): Sitrep AI brief ---
  if (includeSitrep) {
    const sitrepRows = formatSitrepStatusLines(payload, { home, binPath });
    for (const r of sitrepRows) rows.push(r);
  }

  return rows.join("\n");
}
