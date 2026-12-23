/**
 * Workstream & git worktree helpers:
 *  - Asks worktools' `work where --json` which project, workstream and role a folder has,
 *    and falls back to the folder-path rules (`.claude/worktrees/`, `branches/`,
 *    `.worktrees/`, sibling `<repo>-worktrees/`, or `git rev-parse`) without it.
 *  - Workstream keys are `<project>/<ws>`; bare names resolve to the one matching key.
 *  - Infers workstream group (`<ws>-<task>`) and deterministic FNV-1a emoji
 *    (matching coordinator-mod's 24-emoji palette).
 *  - Computes "who owes whom a reply / nudge?" directly from SQLite message threads.
 */

import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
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

export function normalizeFsPath(p) {
  if (!p) return null;
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const HARNESS_TMUX_COMMANDS = {
  codex: new Set(["codex", "codex-cli"]),
};

const SHELL_COMMANDS = new Set([
  "sh",
  "bash",
  "zsh",
  "fish",
  "dash",
  "ksh",
  "tcsh",
  "csh",
  "nu",
  "pwsh",
  "login",
]);

const SEMVER_CMD_RE = /^\d+\.\d+\.\d+(?:[-+][a-z0-9.-]+)?$/i;

function normalizeCommandBasename(cmd) {
  return String(cmd || "")
    .trim()
    .toLowerCase()
    .split("/")
    .pop()
    .replace(/^-/, "");
}

function matchesHarnessForegroundCommand(harness, cmd) {
  const clean = normalizeCommandBasename(cmd);
  if (!clean || SHELL_COMMANDS.has(clean)) return false;
  const h = String(harness || "").trim().toLowerCase();
  if (h === "claude") return clean === "claude" || SEMVER_CMD_RE.test(clean);
  if (h === "agy") return clean === "agy" || clean === "antigravity" || clean === "antigravity-cli";
  if (h === "codex") return clean === "codex" || clean === "codex-cli";
  if (h === "opencode") return clean === "opencode";
  if (h === "cursor") return clean === "cursor" || clean === "cursor-agent";
  // When harness is unspecified, accept only unambiguous known agent binaries.
  return (
    clean === "claude" ||
    SEMVER_CMD_RE.test(clean) ||
    clean === "agy" ||
    clean === "antigravity" ||
    clean === "antigravity-cli" ||
    clean === "codex" ||
    clean === "codex-cli" ||
    clean === "opencode" ||
    clean === "cursor-agent"
  );
}

const RUNTIME_WRAPPERS = new Set(["node", "bun", "deno", "npx", "tsx"]);
const RUNTIME_VALUE_FLAGS = new Set([
  "-r",
  "--require",
  "--import",
  "--loader",
  "--conditions",
  "-C",
  "--preload",
  "--env-file",
  "--tsconfig",
  "--config",
  "-c",
]);
const RUNTIME_INLINE_FLAGS = new Set(["-e", "--eval", "-p", "--print"]);

function matchesHarnessScriptPath(harness, scriptToken) {
  if (!scriptToken) return false;
  const clean = normalizeCommandBasename(scriptToken).replace(/\.(?:m?js|cjs|tsx?)$/, "");
  if (matchesHarnessForegroundCommand(harness, clean)) return true;
  const lowerPath = String(scriptToken).trim().toLowerCase().replace(/\\/g, "/");
  const h = String(harness || "").trim().toLowerCase();
  if ((!h || h === "claude") && /\/@anthropic-ai\/claude-code\/(?:cli|bin\/[^/]+)\.(?:m?js|cjs)$/.test(lowerPath)) {
    return true;
  }
  return false;
}

export function matchesHarnessProcessCommand(harness, commandLine) {
  const trimmed = String(commandLine || "").trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  const exe = tokens[0];
  if (matchesHarnessForegroundCommand(harness, exe)) return true;
  const exeBase = normalizeCommandBasename(exe);
  if (!RUNTIME_WRAPPERS.has(exeBase)) return false;

  // For JS/TS runtime wrappers (node/bun/deno/npx/tsx), inspect only the entrypoint
  // script token so arbitrary arguments (e.g. `node server.js --claude`) never match.
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === "--") {
      idx++;
      break;
    }
    if (RUNTIME_INLINE_FLAGS.has(tok) || /^--(?:eval|print)=/.test(tok)) {
      return false;
    }
    if (RUNTIME_VALUE_FLAGS.has(tok)) {
      idx += 2;
      continue;
    }
    if (tok.startsWith("-")) {
      idx++;
      continue;
    }
    if ((exeBase === "bun" || exeBase === "deno") && tok === "run") {
      idx++;
      continue;
    }
    break;
  }
  return matchesHarnessScriptPath(harness, tokens[idx]);
}

/**
 * Verify via `ps` that `agentPid` is a descendant of `panePid` whose ancestry
 * includes a live foreground (`+`, not Ctrl-Z stopped `T`) process matching `harness`.
 * Handles wrappers like `node`/`bun` or `zsh -c claude` where tmux's `pane_current_command`
 * does not report the agent binary name directly.
 */
function hasLiveForegroundAgentInPane({ harness, pid, panePid, runner = spawnSync }) {
  const child = Number(pid);
  const ancestor = Number(panePid);
  if (!Number.isInteger(child) || child <= 1 || !Number.isInteger(ancestor) || ancestor <= 1) {
    return false;
  }
  try {
    const res = runner("ps", ["-ww", "-eo", "pid=,ppid=,stat=,args="], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (res.status !== 0 || !res.stdout) return false;
    const procs = new Map();
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (m) {
        procs.set(Number(m[1]), { ppid: Number(m[2]), stat: m[3], args: m[4] });
      }
    }
    const chain = [];
    let cur = child;
    let reachedPane = false;
    for (let depth = 0; depth < 16 && cur > 1; depth++) {
      const info = procs.get(cur);
      if (cur === ancestor) {
        if (info) chain.push({ pid: cur, ...info });
        reachedPane = true;
        break;
      }
      if (!info) break;
      chain.push({ pid: cur, ...info });
      cur = info.ppid;
    }
    if (!reachedPane || chain.length === 0) return false;
    // Require an active foreground (`+`, not stopped `T`) process on the chain whose
    // binary or wrapper entrypoint positively matches the requested harness.
    return chain.some(
      (p) => p.stat.includes("+") && !p.stat.includes("T") && matchesHarnessProcessCommand(harness, p.args)
    );
  } catch {
    return false;
  }
}

/**
 * Positively validate that a live tmux pane is currently running the target agent
 * session (and not a reused shell, Ctrl-Z'd shell, or unrelated TUI like vim/ssh).
 */
export function isPaneVerifiedForAgent({ harness, pid, paneCommand, panePid, runner = spawnSync } = {}) {
  if (matchesHarnessForegroundCommand(harness, paneCommand)) return true;
  const cleanCmd = normalizeCommandBasename(paneCommand);
  // Only fall back to process-ancestry inspection when paneCommand is empty or a
  // plausible wrapper (shell or JS/TS runtime) — never verify an unrelated TUI (vim/ssh).
  const allowAncestryFallback = !cleanCmd || SHELL_COMMANDS.has(cleanCmd) || RUNTIME_WRAPPERS.has(cleanCmd);
  if (allowAncestryFallback && pid && panePid) {
    return hasLiveForegroundAgentInPane({ harness, pid, panePid, runner });
  }
  return false;
}

/**
 * Deterministic PID-ancestry tmux-pane lookup for harnesses whose MCP server runs
 * inside a tmux pane with `$TMUX` / `$TMUX_PANE` stripped from its subprocess env
 * (notably Codex CLI spawned via `work open` / `work start`, where tmux may report
 * `pane_current_command=zsh` and `pane_current_path` at the repo root rather than
 * the worktree `cwd`).
 * Walks `pid`'s parent chain up to a live tmux pane's `#{pane_pid}` and verifies
 * that the pane is actively running `harness` in the foreground.
 */
export function findTmuxPaneByPid({ harness, pid, runner = spawnSync } = {}) {
  if (process.env.X_HARNESS_NO_TMUX_DISCOVERY === "1") return null;
  const child = Number(pid);
  if (!harness || !Number.isInteger(child) || child <= 1) return null;
  try {
    const tmuxRes = runner(
      "tmux",
      ["list-panes", "-a", "-F", "#{session_name}:#{window_id}.#{pane_id}\t#{pane_current_command}\t#{pane_pid}"],
      { encoding: "utf8", timeout: 800 }
    );
    if (tmuxRes.status !== 0 || !tmuxRes.stdout) return null;
    const panesByPid = new Map();
    for (const line of tmuxRes.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [target, paneCommand, panePidRaw] = line.split("\t");
      const panePid = Number(panePidRaw);
      if (!target || !Number.isInteger(panePid) || panePid <= 1) continue;
      panesByPid.set(panePid, { target: target.trim(), paneCommand: (paneCommand || "").trim() });
    }
    if (panesByPid.size === 0) return null;

    const psRes = runner("ps", ["-ww", "-eo", "pid=,ppid=,stat=,args="], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (psRes.status !== 0 || !psRes.stdout) return null;
    const procs = new Map();
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/);
      if (m) {
        procs.set(Number(m[1]), { ppid: Number(m[2]), stat: m[3], args: m[4] });
      }
    }

    const chain = [];
    const visited = new Set();
    let cur = child;
    for (let depth = 0; depth < 16 && cur > 1 && !visited.has(cur); depth++) {
      visited.add(cur);
      const info = procs.get(cur);
      if (info) chain.push({ pid: cur, ...info });
      const pane = panesByPid.get(cur);
      if (pane) {
        if (matchesHarnessForegroundCommand(harness, pane.paneCommand)) return pane.target;
        const cleanCmd = normalizeCommandBasename(pane.paneCommand);
        const allowAncestryFallback = !cleanCmd || SHELL_COMMANDS.has(cleanCmd) || RUNTIME_WRAPPERS.has(cleanCmd);
        if (
          allowAncestryFallback &&
          chain.some((p) => p.stat.includes("+") && !p.stat.includes("T") && matchesHarnessProcessCommand(harness, p.args))
        ) {
          return pane.target;
        }
        return null;
      }
      if (!info) break;
      cur = info.ppid;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Fallback tmux-pane lookup for harnesses whose MCP server runs in a detached daemon
 * without `$TMUX` / `$TMUX_PANE` (notably Codex's `app-server-daemon`).
 * Queries `tmux list-panes -a` (which talks to the user's default tmux socket even
 * when `$TMUX` is unset) and returns a target ONLY when there is a single unambiguous
 * pane running that harness in `cwd`.
 */
export function findUniqueTmuxPaneForHarness({ harness, cwd, runner = spawnSync } = {}) {
  if (process.env.X_HARNESS_NO_TMUX_DISCOVERY === "1") return null;
  const allowedCmds = HARNESS_TMUX_COMMANDS[String(harness || "").toLowerCase()];
  const targetPath = normalizeFsPath(cwd);
  if (!allowedCmds || !targetPath) return null;
  try {
    const res = runner(
      "tmux",
      ["list-panes", "-a", "-F", "#{session_name}:#{window_id}.#{pane_id}\t#{pane_current_command}\t#{pane_current_path}"],
      { encoding: "utf8", timeout: 800 }
    );
    if (res.status !== 0 || !res.stdout) return null;
    const matches = [];
    for (const line of res.stdout.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const [target, cmd, panePath] = line.split("\t");
      if (!target || !cmd || !panePath) continue;
      if (!allowedCmds.has(cmd.trim().toLowerCase())) continue;
      if (normalizeFsPath(panePath.trim()) === targetPath) {
        matches.push(target.trim());
      }
    }
    return matches.length === 1 ? matches[0] : null;
  } catch {
    return null;
  }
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
// Matches plain horizontal rules (`──────────`, `----------`) as well as labeled
// rules rendered by Claude Code (`────────── feature/branch ─`).
const DIVIDER_RE = /^(?:[─━]{10,}|[─━]{4,}\s+[^\n─━]{1,120}\s+[─━]+|-{10,})$/;
const EMPTY_PROMPT_RE = /^[❯>›][\s\u00a0]*$/;
// Claude Code renders dim ghost suggestions (`❯ Try "write a test for ..."`) inside its
// empty input box; terminals that expose plain text without ANSI codes (iTerm2, Terminal.app)
// need an explicit placeholder check so fresh sessions aren't mistaken for user drafts.
const CLAUDE_PLACEHOLDER_PROMPT_RE = /^❯[\s\u00a0]+Try[\s\u00a0]+["“][^"”\n]+["”][\s\u00a0]*$/;
// Codex renders dim placeholder text inside its empty prompt line.
const CODEX_PLACEHOLDER_PROMPT_RE =
  /^›[\s\u00a0]+(?:Ask Codex to do anything|Implement \{feature\}|Find and fix a bug in @filename|Explain this codebase|Write tests for @filename|Summarize recent commits|Improve documentation in @filename|Use \/skills to list available skills)[\s\u00a0]*$/i;
const CODEX_PROMPT_LINE_RE = /^›(?:[\s\u00a0]|$)/;
// Inside a framed divider box, real prompt lines start at column 0 (so indented
// status-bar lines like `  ❯ ...` below the bottom divider are never mistaken for drafts).
const FRAMED_DRAFT_PROMPT_RE = /^[❯>›]\s*\S/;
const NON_EMPTY_PROMPT_RE = /^[│┃|]?\s*[❯>›]\s*\S/;
// If a hook marked a session "working" recently, trust it without relying on screen
// scraping; after this grace window, allow recovery if a turn was Escape-cancelled
// (where Stop may not fire) and the pane visibly shows an idle prompt.
export const WORKING_HOOK_TRUST_MS = 15_000;

function isEmptyPromptLine(plainLine, rawLine = plainLine) {
  if (
    EMPTY_PROMPT_RE.test(plainLine) ||
    CLAUDE_PLACEHOLDER_PROMPT_RE.test(plainLine) ||
    CODEX_PLACEHOLDER_PROMPT_RE.test(plainLine)
  ) {
    return true;
  }
  if (rawLine !== plainLine && /^[❯>›](?:[\s\u00a0]|$)/.test(plainLine)) {
    const visible = stripDimAnsi(rawLine).replace(/\s+$/g, "");
    if (visible === "" || EMPTY_PROMPT_RE.test(visible)) return true;
  }
  return false;
}

function isUserDraftPromptLine(plainLine, { framed = false, rawLine = plainLine } = {}) {
  if (isEmptyPromptLine(plainLine, rawLine)) return false;
  const re = framed ? FRAMED_DRAFT_PROMPT_RE : NON_EMPTY_PROMPT_RE;
  return re.test(plainLine);
}

/**
 * Strip OSC and CSI ANSI escape sequences from `tmux capture-pane -e` output.
 */
export function stripAnsi(text) {
  return String(text ?? "")
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

/**
 * Remove ANSI SGR dim (code 2) spans while stripping all ANSI escape sequences.
 * Used exclusively to distinguish ghost/placeholder suggestions (rendered dim by
 * Claude Code, Codex, etc.) from real user-typed draft text on a prompt line.
 */
export function stripDimAnsi(text) {
  const src = String(text ?? "").replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  let out = "";
  let dim = false;
  let i = 0;
  while (i < src.length) {
    if (src[i] === "\x1b" && src[i + 1] === "[") {
      let j = i + 2;
      while (j < src.length && (src.charCodeAt(j) < 0x40 || src.charCodeAt(j) > 0x7e)) j++;
      if (j < src.length) {
        if (src[j] === "m") {
          const params = src.slice(i + 2, j);
          const codes = params === "" ? [0] : params.split(";").map((p) => (p === "" ? 0 : Number(p)));
          for (const c of codes) {
            if (c === 2) dim = true;
            else if (c === 0 || c === 22) dim = false;
          }
        }
        i = j + 1;
        continue;
      }
    }
    if (!dim) out += src[i];
    i++;
  }
  return out;
}

function splitTailLines(capturedText) {
  const rawAll = capturedText.split(/\r?\n/);
  let end = rawAll.length;
  while (end > 0 && stripAnsi(rawAll[end - 1]).trim() === "") {
    end--;
  }
  const rawTail = rawAll.slice(Math.max(0, end - 18), end);
  const plainTail = rawTail.map((l) => stripAnsi(l).replace(/\s+$/g, ""));
  return { rawTail, plainTail };
}

/**
 * Locate a framed input box (`DIVIDER_RE` -> prompt -> optional `DIVIDER_RE`) in `tail`.
 * Returns `{ index, hasDraft, empty }` or `null` if no framed prompt box is present.
 */
function findFramedPrompt(plainTail, rawTail = plainTail) {
  for (let i = plainTail.length - 1; i >= 1; i--) {
    if (!DIVIDER_RE.test(plainTail[i - 1])) continue;
    const line = plainTail[i];
    const rawLine = rawTail[i];
    if (isEmptyPromptLine(line, rawLine)) {
      const next = plainTail[i + 1] ?? "";
      const hasContinuation = Boolean(next && !DIVIDER_RE.test(next));
      return { index: i, empty: !hasContinuation, hasDraft: hasContinuation };
    }
    if (isUserDraftPromptLine(line, { framed: true, rawLine })) {
      return { index: i, empty: false, hasDraft: true };
    }
  }
  return null;
}

/**
 * Locate an unframed Codex prompt line (`› ...` at column 0) near the bottom of `tail`
 * (Codex renders 1-3 status footer lines below its dividerless prompt).
 */
function findCodexPrompt(plainTail, rawTail = plainTail) {
  let seenNonEmpty = 0;
  for (let i = plainTail.length - 1; i >= 0 && seenNonEmpty < 6; i--) {
    const line = plainTail[i];
    if (!line.trim()) continue;
    seenNonEmpty++;
    if (CODEX_PROMPT_LINE_RE.test(line)) {
      const empty = isEmptyPromptLine(line, rawTail[i]);
      return { index: i, empty, hasDraft: !empty };
    }
  }
  return null;
}

/**
 * Check whether the user has typed unsent draft text into the pane's input box.
 * Inspects a framed input box first so footer status lines below the bottom divider
 * (such as Claude Code / sitrep `❯ ...` summary rows) never trigger false positives.
 */
export function hasUserDraftInPane(capturedText) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const { plainTail, rawTail } = splitTailLines(capturedText);

  const framed = findFramedPrompt(plainTail, rawTail);
  if (framed) return framed.hasDraft;

  const codex = findCodexPrompt(plainTail, rawTail);
  if (codex) return codex.hasDraft;

  // Catch boxed `│ > text │` and plain bottom prompts
  const nonEmptyIdx = [];
  for (let i = 0; i < plainTail.length; i++) {
    if (plainTail[i].trim().length > 0) nonEmptyIdx.push(i);
  }
  for (const idx of nonEmptyIdx.slice(-6)) {
    if (isUserDraftPromptLine(plainTail[idx].trim(), { rawLine: rawTail[idx].trim() })) return true;
  }
  return false;
}

/**
 * Determine whether a non-idle pane is actively generating (safe to Escape-interrupt)
 * vs. showing a permission/selection modal or containing user-typed input text.
 */
export function isPaneSafeToInterrupt(capturedText) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const { plainTail } = splitTailLines(capturedText);
  const tailJoined = plainTail.join("\n");
  if (MODAL_OR_PROMPT_RE.test(tailJoined)) return false;
  if (!ACTIVE_GENERATING_RE.test(tailJoined)) return false;
  if (hasUserDraftInPane(capturedText)) return false;
  return true;
}

/**
 * Minimal safety guard used when lifecycle hooks have already confirmed the session
 * is idle/done: blocks on visible modals, active spinners/generation near the
 * prompt, or user-typed draft text.
 *
 * When no recognized prompt is visible (e.g. a future redesigned TUI), fails closed
 * unless `paneVerified` positively confirmed the pane is running the live agent
 * session — preventing stale hook state from typing into a reused shell or TUI.
 */
export function isPaneSafeForHookIdleNudge(capturedText, { paneVerified = false } = {}) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const { plainTail, rawTail } = splitTailLines(capturedText);
  if (MODAL_OR_PROMPT_RE.test(plainTail.join("\n"))) return false;
  if (hasUserDraftInPane(capturedText)) return false;

  const framed = findFramedPrompt(plainTail, rawTail);
  if (framed) {
    const justAbove = plainTail.slice(Math.max(0, framed.index - 4), framed.index - 1);
    if (ACTIVE_GENERATING_RE.test(justAbove.join("\n"))) return false;
    const afterPrompt = plainTail.slice(framed.index + 1);
    if (ACTIVE_GENERATING_RE.test(afterPrompt.join("\n"))) return false;
    return true;
  }

  const codex = findCodexPrompt(plainTail, rawTail);
  if (codex) {
    const around = [
      ...plainTail.slice(Math.max(0, codex.index - 4), codex.index),
      ...plainTail.slice(codex.index + 1),
    ];
    if (ACTIVE_GENERATING_RE.test(around.join("\n"))) return false;
    return true;
  }

  if (!paneVerified) return false;
  const recentNonEmpty = plainTail.filter((l) => l.trim().length > 0).slice(-6);
  if (ACTIVE_GENERATING_RE.test(recentNonEmpty.join("\n"))) return false;
  return true;
}

/**
 * Determine from `tmux capture-pane -p -e` (or plain `-p`) text whether an agent
 * TUI pane is sitting idle at an empty input prompt (safe to nudge) vs. busy, in a
 * modal dialog, or has user-typed text in the input box.
 *
 * Used as a fallback when hook-driven `attention` state is not available.
 */
export function isPaneIdleForNudge(capturedText) {
  return isInputBoxIdle(capturedText);
}

/**
 * Safely wake an idle recipient pane in tmux by sending a literal wake prompt
 * only when the pane is not in copy-mode and is sitting at an empty idle prompt.
 */
export function sleepSyncMs(ms) {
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
 * Determine whether the input box is idle and empty (used for fallback idle detection
 * and post-Escape polling):
 * - Blocks on any modal/permission dialog.
 * - Blocks if active generation (e.g. "✻ Thinking… (esc to interrupt)", spinners)
 *   appears immediately above or below the prompt.
 * - Allows historical completed lines like "✻ Thought for 4s" above the divider.
 * - Ignores ANSI SGR dim placeholder/ghost suggestions (Claude Code, Codex, etc.).
 * - Recognizes Claude Code labeled dividers, Agy dividers, Codex prompts, and plain prompts.
 */
export function isInputBoxIdle(capturedText) {
  if (!capturedText || typeof capturedText !== "string") return false;
  const { plainTail, rawTail } = splitTailLines(capturedText);
  if (MODAL_OR_PROMPT_RE.test(plainTail.join("\n"))) return false;

  // 1. Framed TUI input box (Claude Code `❯`, Antigravity `>`, Codex `›` between rules)
  const framed = findFramedPrompt(plainTail, rawTail);
  if (framed) {
    if (!framed.empty) return false;
    const justAbove = plainTail.slice(Math.max(0, framed.index - 4), framed.index - 1);
    if (ACTIVE_GENERATING_RE.test(justAbove.join("\n"))) return false;
    const afterPrompt = plainTail.slice(framed.index + 1);
    if (ACTIVE_GENERATING_RE.test(afterPrompt.join("\n"))) return false;
    return true;
  }

  // 2. Unframed Codex prompt (`›` or dim placeholder above footer lines)
  const codex = findCodexPrompt(plainTail, rawTail);
  if (codex) {
    if (!codex.empty) return false;
    const justAbove = plainTail.slice(Math.max(0, codex.index - 4), codex.index);
    if (ACTIVE_GENERATING_RE.test(justAbove.join("\n"))) return false;
    const afterPrompt = plainTail.slice(codex.index + 1);
    if (ACTIVE_GENERATING_RE.test(afterPrompt.join("\n"))) return false;
    return true;
  }

  // 3. Plain/unframed bottom prompt line
  const nonEmptyIdx = [];
  for (let i = 0; i < plainTail.length; i++) {
    if (plainTail[i].length > 0) nonEmptyIdx.push(i);
  }
  const lastIdx = nonEmptyIdx[nonEmptyIdx.length - 1];
  if (lastIdx === undefined || !isEmptyPromptLine(plainTail[lastIdx], rawTail[lastIdx])) return false;
  const justAbove = nonEmptyIdx.slice(Math.max(0, nonEmptyIdx.length - 4), nonEmptyIdx.length - 1).map((i) => plainTail[i]);
  if (ACTIVE_GENERATING_RE.test(justAbove.join("\n"))) return false;
  return true;
}

export function nudgeIdleTmuxPane(
  tmuxTarget,
  nudgeText = "Check x-harness inbox",
  {
    runner = spawnSync,
    // 350ms clears TUI paste-burst detectors (e.g. codex-tui treats rapid Enter
    // right after a burst of literal keys as a pasted newline instead of submit).
    enterDelayMs = runner === spawnSync ? 350 : 0,
    allowInterrupt = false,
    interruptPollAttempts = 5,
    interruptPollMs = runner === spawnSync ? 200 : 0,
    attention = null,
    attentionAt = null,
    harness = null,
    pid = null,
    now = Date.now(),
  } = {}
) {
  const paneId = extractTmuxPaneId(tmuxTarget);
  if (!paneId) return { nudged: false, reason: "invalid_target" };

  // Hook-driven attention state is authoritative when available:
  // - "blocked": user is at a permission/input dialog -> never nudge or interrupt.
  // - "working": active turn -> skip wake_idle during the trust window (Stop hook handles it).
  const cleanAttention = typeof attention === "string" ? attention.trim().toLowerCase() : null;
  if (cleanAttention === "blocked") {
    return { nudged: false, reason: allowInterrupt ? "unsafe_to_interrupt" : "blocked_on_prompt" };
  }
  const workingFresh =
    cleanAttention === "working" &&
    (!attentionAt || now - Number(attentionAt) < WORKING_HOOK_TRUST_MS);
  if (workingFresh && !allowInterrupt) {
    return { nudged: false, reason: "busy_or_active" };
  }

  try {
    const modeRes = runner(
      "tmux",
      ["display-message", "-t", paneId, "-p", "#{pane_in_mode}\t#{pane_dead}\t#{pane_current_command}\t#{pane_pid}"],
      {
        encoding: "utf8",
        timeout: 800,
      }
    );
    if (modeRes.status !== 0) return { nudged: false, reason: "tmux_unavailable" };
    const [paneInMode = "", paneDead = "", paneCommandRaw = "", panePidRaw = ""] = String(modeRes.stdout || "")
      .trim()
      .split("\t");
    const paneCommand = paneCommandRaw.trim();
    if (paneInMode === "1") {
      return { nudged: false, reason: "pane_in_mode" };
    }
    if (paneDead === "1") {
      return { nudged: false, reason: "pane_dead" };
    }
    const panePid = Number.parseInt(panePidRaw, 10) || null;
    const paneVerified = isPaneVerifiedForAgent({ harness, pid, paneCommand, panePid, runner });
    // If tmux reports a foreground command and we cannot positively verify it is the
    // live target agent (e.g. reused shell, Ctrl-Z'd agent, or unrelated TUI like
    // vim/ssh), never send keys even if an old agent prompt remains visible on screen.
    if (paneCommand && !paneVerified) {
      return { nudged: false, reason: "pane_not_agent" };
    }

    const capRes = runner("tmux", ["capture-pane", "-p", "-e", "-t", paneId, "-S", "-20"], {
      encoding: "utf8",
      timeout: 800,
    });
    if (capRes.status !== 0) return { nudged: false, reason: "capture_failed" };
    const captured = capRes.stdout || "";

    const hookConfirmedIdle = cleanAttention === "idle" || cleanAttention === "done";
    const idle = hookConfirmedIdle
      ? isPaneSafeForHookIdleNudge(captured, { paneVerified })
      : isPaneIdleForNudge(captured);

    if (!idle) {
      if (!allowInterrupt) {
        const plainTailJoined = splitTailLines(captured).plainTail.join("\n");
        if (MODAL_OR_PROMPT_RE.test(plainTailJoined)) {
          return { nudged: false, reason: "blocked_on_prompt" };
        }
        if (hookConfirmedIdle && hasUserDraftInPane(captured)) {
          return { nudged: false, reason: "user_typing" };
        }
        if (hookConfirmedIdle && !paneVerified && !ACTIVE_GENERATING_RE.test(plainTailJoined)) {
          return { nudged: false, reason: "pane_not_agent" };
        }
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
        const postEscCap = runner("tmux", ["capture-pane", "-p", "-e", "-t", paneId, "-S", "-20"], {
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
  // Sibling layout made by `launch --worktree` when a repo has no branches/ or .worktrees/:
  // `<parent>/<repo>-worktrees/<name>`. The root is `<parent>/<repo>`.
  const sib = /\/([^/]+)-worktrees\//.exec(norm);
  if (sib && sib[1]) {
    return { norm, at: sib.index, len: sib[0].length, rootEnd: sib.index + 1 + sib[1].length };
  }
  return null;
}

function markerRoot(m) {
  return m.rootEnd !== undefined ? m.norm.slice(0, m.rootEnd) : m.norm.slice(0, m.at);
}

function fallbackFolderOf(cwd) {
  const m = findWorktreeMarker(cwd);
  if (m) {
    return m.norm.slice(m.at + m.len).split("/")[0] || basename(cwd);
  }
  return basename(resolve(cwd || "."));
}

function fallbackRootOf(cwd, gitCommonDir = null) {
  const m = findWorktreeMarker(cwd);
  // The sibling `<repo>-worktrees/` rule is a guess from the name: git's answer wins.
  if (m && !(m.rootEnd !== undefined && gitCommonDir)) return markerRoot(m);
  if (gitCommonDir) {
    // Common dir is `<root>/.git` or bare repo root
    return basename(gitCommonDir) === ".git" ? dirname(gitCommonDir) : gitCommonDir;
  }
  return resolve(cwd || ".");
}

function fallbackWorkstream(cwd) {
  const m = findWorktreeMarker(cwd);
  if (!m) return null;
  const folder = fallbackFolderOf(cwd);
  if (folder === "orchestrator") return "orchestrator";
  const match = /^([A-Za-z0-9_.]+)-./.exec(folder);
  const ws = match?.[1]?.toLowerCase() ?? null;
  return ws && canBeWorkstream(ws) ? ws : null;
}

function fallbackRole(cwd) {
  const folder = fallbackFolderOf(cwd).toLowerCase();
  if (folder === "orchestrator" || folder.endsWith("-orch")) return "orchestrator";
  if (folder.endsWith("-coord") || folder === "coordinator") return "coordinator";
  if (findWorktreeMarker(cwd) && fallbackWorkstream(cwd)) return "builder";
  return "solo";
}

/**
 * Project name for a root folder when `work` has no answer: the root's folder name. A git root
 * inside a layout (`<root>/branches/main`) names its container (`<root>`).
 */
function fallbackProject(root) {
  if (!root) return null;
  const trimmed = String(root).replace(/\/+$/, "");
  const inner = findWorktreeMarker(trimmed + "/");
  const base = inner ? markerRoot(inner) : trimmed;
  // `<project>/main` (worktools layout): the checkout is named after its branch, not the project.
  const name = /^(main|master)$/i.test(basename(base)) ? basename(dirname(base)) : basename(base);
  return cleanProjectName(name);
}

const WORK_ROLE_MAP = { coord: "coordinator", orch: "orchestrator" };

function defaultWorkBin() {
  return process.env.X_HARNESS_WORK_BIN || "work";
}

/**
 * Ask worktools' `work where <folder> --json`. Returns the parsed answer, or null when
 * `work` is missing, fails, times out, or says the folder is outside every project.
 */
const workCache = new Map();

export function askWorkWhere(cwd, { runner = spawnSync, bin = defaultWorkBin() } = {}) {
  if (!bin || bin === "0" || bin === "off") return null;
  const cacheKey = runner === spawnSync ? `${bin}\0${cwd}` : null;
  if (cacheKey && workCache.has(cacheKey)) return workCache.get(cacheKey);
  const answer = runWorkWhere(cwd, runner, bin);
  if (cacheKey) workCache.set(cacheKey, answer);
  return answer;
}

function runWorkWhere(cwd, runner, bin) {
  try {
    const res = runner(bin, ["where", String(cwd), "--json"], { encoding: "utf8", timeout: 1500 });
    if (!res || res.error || res.status !== 0 || !res.stdout) return null;
    const data = JSON.parse(String(res.stdout));
    if (!data || typeof data !== "object") return null;
    if (!data.project || !data.root || data.kind === "outside") return null;
    return data;
  } catch {
    return null;
  }
}

const whereCache = new Map();

/** Clear the per-process `whereIs` cache (tests). */
export function clearWhereCache() {
  whereCache.clear();
  workCache.clear();
}

/**
 * Which project and workstream a folder belongs to. Calls `work where` once per folder per
 * process and falls back to the folder-path rules when `work` has no answer.
 *
 * Returns { project, root, folder, ws, key, role, source }. `folder` is `work`'s view and can
 * differ from worktreeFolderOf (the path rule handoff names use): use that one for file names. `ws` is the bare workstream
 * (`frag`), `key` the qualified one (`dupe-com/frag`), `source` "work" or "fallback".
 * `root` is null on the fallback path: callers that need it use `worktreeRootOf`, which can
 * also consult git.
 */
export function whereIs(cwd, { runner, bin, gitCommonDir = null, useCache = true } = {}) {
  const abs = resolve(cwd || ".");
  const cacheKey = `${abs}\0${gitCommonDir || ""}`;
  if (useCache && runner === undefined && bin === undefined && whereCache.has(cacheKey)) {
    return whereCache.get(cacheKey);
  }
  let out;
  const work = askWorkWhere(abs, { ...(runner ? { runner } : {}), ...(bin !== undefined ? { bin } : {}) });
  if (work) {
    const project = cleanProjectName(work.project);
    const rawWs = work.ws ? String(work.ws).toLowerCase() : null;
    const ws = rawWs && (canBeWorkstream(rawWs) || rawWs === "orchestrator") ? rawWs : null;
    const role = WORK_ROLE_MAP[work.role] || (ws ? "builder" : "solo");
    out = {
      project,
      root: String(work.root),
      folder: work.folder ? String(work.folder) : basename(abs),
      ws,
      key: ws && project ? `${project}/${ws}` : ws,
      role,
      source: "work",
    };
  } else {
    const ws = fallbackWorkstream(abs);
    const m = findWorktreeMarker(abs);
    const root = m || gitCommonDir ? fallbackRootOf(abs, gitCommonDir) : null;
    const project = m ? fallbackProject(markerRoot(m)) : root ? fallbackProject(root) : null;
    out = {
      project,
      root,
      folder: fallbackFolderOf(abs),
      ws,
      key: ws && project ? `${project}/${ws}` : ws,
      role: fallbackRole(abs),
      source: "fallback",
    };
  }
  if (useCache && runner === undefined && bin === undefined) whereCache.set(cacheKey, out);
  return out;
}

// Handoff file names (`<folder>.md`) depend on this: it keeps the folder-path rule.
export function worktreeFolderOf(cwd) {
  return fallbackFolderOf(cwd);
}

/**
 * The folder x-harness runs `git -C` in and keys memory on. It keeps the folder-path rules:
 * `work where`'s root is the project container, which is not a git repo in the
 * `<project>/main` + `<project>/branches/` layout.
 */
export function worktreeRootOf(cwd, gitCommonDir = null) {
  return fallbackRootOf(cwd, gitCommonDir);
}

/** Project for a stored root folder (e.g. a workstreams row's repo_root). Cached per folder. */
export function projectForRoot(root) {
  if (!root) return null;
  const git = detectGitContext(root);
  const w = whereIs(root, { gitCommonDir: git.gitCommonDir });
  return w.project ?? fallbackProject(root);
}

/** Project for a folder: `work where`'s answer, else the root folder's name (git-aware). */
export function projectOf(cwd, gitCommonDir = null) {
  return whereIs(cwd, { gitCommonDir }).project;
}

export function canBeWorkstream(name) {
  return /^[a-zA-Z0-9_.]+$/.test(name) && name !== "all" && name !== "main" && name !== "master";
}

/**
 * Infer the bare workstream name from a worktree folder (`<ws>-<task>` -> `<ws>`).
 * Returns null if not inside a worktree layout or if folder has no dash.
 */
export function inferWorkstream(cwd) {
  return whereIs(cwd).ws;
}

/**
 * Infer the qualified workstream key (`<project>/<ws>`) for a folder, or the bare name when
 * the project is unknown, or null.
 */
export function inferWorkstreamKey(cwd, gitCommonDir = null) {
  const w = whereIs(cwd, { gitCommonDir });
  if (!w.ws) return null;
  return w.project ? `${w.project}/${w.ws}` : w.ws;
}

export function inferRole(cwd) {
  return whereIs(cwd).role;
}

// ---- Workstream keys: `<project>/<ws>` ----

export const MAX_WS_LEN = 32;
export const MAX_PROJECT_LEN = 64;

function cleanSegment(input, maxLen) {
  return String(input ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/, "");
}

export function cleanProjectName(input) {
  return cleanSegment(input, MAX_PROJECT_LEN) || null;
}

/** The workstream part of a key: `dupe-com/frag` -> `frag`, `frag` -> `frag`. */
export function workstreamBare(key) {
  if (!key) return key ?? null;
  const s = String(key);
  return s.slice(s.lastIndexOf("/") + 1);
}

/** The project part of a key, or null for a bare name. */
export function workstreamProject(key) {
  if (!key) return null;
  const s = String(key);
  const at = s.lastIndexOf("/");
  return at > 0 ? s.slice(0, at) : null;
}

/**
 * Clean a workstream name or key without looking anything up. `Dupe-Com/Frag` ->
 * `dupe-com/frag`; `frag` stays bare. Returns null when nothing valid is left.
 */
export function cleanWorkstreamKey(input) {
  if (input === undefined || input === null) return null;
  const raw = String(input).trim();
  if (!raw) return null;
  const at = raw.lastIndexOf("/");
  if (at < 0) return cleanSegment(raw, MAX_WS_LEN) || null;
  const project = cleanProjectName(raw.slice(0, at));
  const ws = cleanSegment(raw.slice(at + 1), MAX_WS_LEN);
  if (!ws) return null;
  return project ? `${project}/${ws}` : ws;
}

export function qualifyWorkstream(project, ws) {
  const clean = cleanWorkstreamKey(ws);
  if (!clean || clean.includes("/")) return clean;
  const p = cleanProjectName(project);
  return p ? `${p}/${clean}` : clean;
}

/** Every workstream key the database knows: the workstreams table, agents, items and board. */
export function knownWorkstreamKeys(db) {
  const rows = [
    ...db.all("SELECT name AS k FROM workstreams"),
    ...db.all("SELECT DISTINCT workstream AS k FROM agents WHERE workstream IS NOT NULL"),
    ...db.all("SELECT DISTINCT workstream AS k FROM workstream_items"),
    ...db.all("SELECT DISTINCT workstream AS k FROM board_events"),
    ...db.all("SELECT DISTINCT workstream AS k FROM orch_actions"),
  ];
  return [...new Set(rows.map((r) => r.k).filter(Boolean))];
}

/** Whether some table already stores this exact workstream name. */
export function workstreamExists(db, key) {
  return Boolean(
    db.get("SELECT 1 AS ok FROM workstreams WHERE name = ?", key) ||
      db.get("SELECT 1 AS ok FROM agents WHERE workstream = ? LIMIT 1", key) ||
      db.get("SELECT 1 AS ok FROM workstream_items WHERE workstream = ? LIMIT 1", key) ||
      db.get("SELECT 1 AS ok FROM board_events WHERE workstream = ? LIMIT 1", key) ||
      db.get("SELECT 1 AS ok FROM orch_actions WHERE workstream = ? LIMIT 1", key)
  );
}

/** Qualified keys whose workstream part is `bare` (`frag` -> [`dupe-com/frag`, ...]). */
export function qualifiedKeysFor(db, bare) {
  return knownWorkstreamKeys(db)
    .filter((k) => k.includes("/") && workstreamBare(k) === bare)
    .sort();
}

/** The project folder for coordinators that live outside any repo (`~/Work/_ops/<ws>-coord`). */
export const OPS_PROJECT = "_ops";

function hasCoordinatorRow(db, key) {
  if (db.get("SELECT 1 AS ok FROM agents WHERE role = 'coordinator' AND workstream = ? LIMIT 1", key)) return true;
  if (workstreamProject(key) !== OPS_PROJECT) return false;
  // Sessions offline for a day are pruned. An `_ops` board keeps its claim through its recorded
  // owner while that handle has no session row at all; a coordinator that registers on another
  // board gives up its `_ops` boards (core.mjs upsertWorkstreamOwner).
  const owner = db.get("SELECT owner_agent FROM workstreams WHERE name = ?", key)?.owner_agent;
  return Boolean(owner) && !db.get("SELECT 1 AS ok FROM agents WHERE name = ?", owner);
}

/**
 * Which coordinator a workstream key reports to. A coordinator in `~/Work/_ops` registers as
 * `_ops/agy`, while its builders in project folders register as `dupe-com/agy`. A key whose own
 * workstream has no coordinator session goes to `_ops/<ws>` when a coordinator is registered
 * there. The signal is the coordinator's own agents row (names are unique, so moving the
 * coordinator moves its row), not whether its process is alive, so a restart changes nothing.
 * Every other key, bare legacy keys included, is returned as is.
 */
export function coordinatorRouteKey(db, key) {
  // Bare legacy keys (`agy`, unmigrated databases) keep their own board.
  if (!key || !workstreamProject(key) || workstreamProject(key) === OPS_PROJECT) return key;
  if (hasCoordinatorRow(db, key)) return key;
  const ops = `${OPS_PROJECT}/${workstreamBare(key)}`;
  return hasCoordinatorRow(db, ops) ? ops : key;
}

/**
 * The keys a coordinator for `key` sees sessions under: the key itself and, for an `_ops/<ws>`
 * key, every `<project>/<ws>` that reports to it (see coordinatorRouteKey).
 */
export function workstreamFamily(db, key) {
  if (!key) return [];
  if (workstreamProject(key) !== OPS_PROJECT || !hasCoordinatorRow(db, key)) return [key];
  const siblings = qualifiedKeysFor(db, workstreamBare(key)).filter(
    (k) => k !== key && coordinatorRouteKey(db, k) === key
  );
  return [key, ...siblings];
}

/**
 * True when tmux tabs titled with `key`'s bare name ("chat Coordinator", "chat builders 1")
 * may belong to another project's workstream of the same name, so a title can't say whose
 * tab it is. `key` itself counts even before the database has seen it. Not shared when an
 * `_ops/<ws>` coordinator has every such key report to it: that is one coordinator, one tab.
 */
export function bareNameShared(db, key) {
  const clean = cleanWorkstreamKey(key);
  const bare = workstreamBare(clean);
  if (!bare) return false;
  const keys = new Set(qualifiedKeysFor(db, bare));
  if (clean.includes("/")) keys.add(clean);
  if (keys.size < 2) return false;
  const ops = `${OPS_PROJECT}/${bare}`;
  return !(
    keys.has(ops) &&
    hasCoordinatorRow(db, ops) &&
    [...keys].every((k) => k === ops || coordinatorRouteKey(db, k) === ops)
  );
}

/** Like resolveWorkstreamKey, but a non-empty input that cleans to nothing (`alpha/`) is an error. */
export function requireWorkstreamKey(db, input, opts = {}) {
  const key = resolveWorkstreamKey(db, input, opts);
  if (!key) throw new Error(`Invalid workstream "${input}". Use <project>/<ws> or a bare name.`);
  return key;
}

/**
 * Turn what a caller passed (`frag` or `dupe-com/frag`) into the stored key.
 *  1. A name some table already stores exactly is used as is.
 *  2. Unmigrated database: `dupe-com/frag` joins the legacy bare `frag` row when that row's
 *     repo_root is in project dupe-com.
 *  3. A bare name resolves to the one qualified key that ends with `/<name>`.
 *  4. Two or more such keys (two projects) is an error naming them, unless one is `_ops/<name>`
 *     with a coordinator and the others report to it (coordinatorRouteKey): then `_ops/<name>`.
 *  5. Otherwise the name is qualified with the caller's project, or stays bare if unknown.
 */
export function resolveWorkstreamKey(db, input, { project = null, projectFor = projectForRoot } = {}) {
  const clean = cleanWorkstreamKey(input);
  if (!clean) return null;
  if (workstreamExists(db, clean)) return clean;
  const bare = workstreamBare(clean);
  const qualified = qualifiedKeysFor(db, bare);
  if (clean.includes("/")) {
    const legacy = db.get("SELECT repo_root FROM workstreams WHERE name = ?", bare);
    if (legacy && projectFor(legacy.repo_root) === workstreamProject(clean)) return bare;
    return clean;
  }
  if (qualified.length === 1) return qualified[0];
  // An `_ops` coordinator claims the bare name when every other key with it reports to it.
  const ops = `${OPS_PROJECT}/${bare}`;
  if (
    qualified.length > 1 &&
    qualified.includes(ops) &&
    hasCoordinatorRow(db, ops) &&
    qualified.every((k) => k === ops || coordinatorRouteKey(db, k) === ops)
  ) {
    return ops;
  }
  if (qualified.length > 1) {
    throw new Error(
      `Workstream "${clean}" is ambiguous: ${qualified.join(", ")}. Use the full <project>/<ws> name.`
    );
  }
  return qualifyWorkstream(project, clean);
}

// Hashes the bare name, so `dupe-com/frag` and `frag` get the same emoji as the mod's tabs.
export function workstreamEmoji(key) {
  if (!key) return "◆";
  const name = workstreamBare(key);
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
