/**
 * Cross-harness session launcher (`x-harness launch`):
 * Builds and optionally spawns an agent session for any supported harness
 * (`claude`, `agy`, `codex`, `opencode`, `cursor`) with consistent role/workstream
 * env vars, deterministic emoji tmux window titles, and starter prompts.
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { agyRemoteControlEnabled, promptMarker, spawnRemoteControlWaiter } from "./agy-remote-control.mjs";
import { sanitizeSegment } from "./core.mjs";
import {
  cleanWorkstreamKey,
  detectGitContext,
  inferRole,
  inferWorkstreamKey,
  sleepSyncMs,
  workstreamBare,
  workstreamEmoji,
  worktreeRootOf,
} from "./workstream.mjs";

export const VALID_HARNESSES = ["claude", "agy", "codex", "opencode", "cursor"];
export const VALID_ROLES = ["solo", "builder", "coordinator", "orchestrator"];

export function shellQuote(arg) {
  const s = String(arg ?? "");
  if (s === "") return "''";
  return /[^a-zA-Z0-9_./:@=-]/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s;
}

export function buildWindowTitle({ name, role, workstream: wsKey }) {
  if (role === "orchestrator") return "Orchestrator";
  // Tab titles keep the bare name (`frag`), as before `<project>/<ws>` keys.
  const workstream = workstreamBare(wsKey);
  const emoji = workstream ? workstreamEmoji(workstream) : "";
  if (role === "coordinator" && workstream) {
    return `${emoji} ${workstream} Coordinator`.trim();
  }
  if (workstream) {
    return `${emoji} ${name || workstream}`.trim();
  }
  return name || "x-harness";
}

export function buildStarterPrompt({ name, role, workstream, customPrompt }) {
  if (customPrompt) return String(customPrompt).trim();
  const handle = name || `${role}${workstream ? `-${workstream}` : ""}`;
  if (role === "coordinator") {
    const ws = workstream || "<workstream>";
    return `Register via inbox_register(name: "${handle}", role: "coordinator", workstream: "${ws}"), then run coord_status(workstream: "${ws}"), coord_sessions(workstream: "${ws}"), and inbox_check().`;
  }
  if (role === "orchestrator") {
    return `Register via inbox_register(name: "${handle}", role: "orchestrator"), then run orch_digest() and orch_check().`;
  }
  if (role === "builder" && workstream) {
    return `Register via inbox_register(name: "${handle}", role: "builder", workstream: "${workstream}") and check inbox_check() for any instructions.`;
  }
  return null;
}

/**
 * Detect the caller's active tmux session name when running inside tmux.
 */
export function detectCurrentTmuxSession(runner = spawnSync) {
  if (!process.env.TMUX) return null;
  try {
    const res = runner("tmux", ["display-message", "-p", "#{session_name}"], {
      encoding: "utf8",
      timeout: 800,
    });
    if (res.status === 0 && res.stdout && res.stdout.trim()) {
      return res.stdout.trim();
    }
  } catch {
    // tmux unavailable
  }
  return null;
}

/**
 * Normalize a CLI mode or permission_mode string to a canonical x-harness ceiling
 * (`plan` | `ask` | `auto` | `full`), or null if it is not a recognized ceiling.
 */
export function normalizeCanonicalCeiling(mode) {
  if (!mode) return null;
  const s = String(mode).trim().toLowerCase();
  if (s === "plan" || s === "read-only") return "plan";
  if (s === "ask" || s === "default") return "ask";
  if (s === "auto" || s === "acceptedits" || s === "accept-edits" || s === "workspace-write") return "auto";
  if (s === "full" || s === "bypasspermissions" || s === "bypass" || s === "danger-full-access") return "full";
  return null;
}

/**
 * Shared mode/permission-mode -> harness CLI flag mapper used by both
 * interactive `x-harness launch` and headless `inbox_delegate`.
 */
export function mapHarnessModeArgs(harness, mode, { headless = false } = {}) {
  if (!mode) return [];
  const h = String(harness || "claude").toLowerCase();
  const raw = String(mode).trim();
  if (!raw) return [];
  const rawLower = raw.toLowerCase();
  const canonical = normalizeCanonicalCeiling(raw);

  switch (h) {
    case "claude": {
      if (canonical === "plan") return ["--permission-mode", "plan"];
      if (canonical === "ask") return ["--permission-mode", "default"];
      if (canonical === "auto") return ["--permission-mode", "acceptEdits"];
      if (canonical === "full") return ["--dangerously-skip-permissions"];
      return ["--permission-mode", raw];
    }
    case "agy": {
      if (rawLower === "accept-edits" || rawLower === "acceptedits") return ["--mode", "accept-edits"];
      if (canonical === "plan") return ["--mode", "plan"];
      if (canonical === "ask") return [];
      if (canonical === "auto") return ["--mode", "auto"];
      if (canonical === "full") return ["--dangerously-skip-permissions"];
      return ["--mode", raw];
    }
    case "codex": {
      if (canonical === "plan" || canonical === "ask") return ["--sandbox", "read-only"];
      if (canonical === "auto") return ["--sandbox", "workspace-write"];
      if (canonical === "full") return ["--dangerously-bypass-approvals-and-sandbox"];
      return [];
    }
    case "opencode":
    case "cursor": {
      if (headless && (canonical === "plan" || canonical === "ask")) {
        throw new Error(
          `Harness "${h}" does not enforce restricted permission_mode "${canonical}" in headless delegation. Use agy, claude, or codex for plan/ask runs.`
        );
      }
      return [];
    }
    default:
      return [];
  }
}

/**
 * Resolve the harness binary and CLI arguments for launching an interactive session.
 */
export function buildHarnessCommand({ harness, prompt, model, effort, mode, extraArgs = [] }) {
  const h = String(harness || "claude").toLowerCase();
  if (!VALID_HARNESSES.includes(h)) {
    throw new Error(`Unsupported harness "${harness}". Expected one of: ${VALID_HARNESSES.join(", ")}.`);
  }

  const m = model ? String(model).trim() : "";
  const eff = effort ? String(effort).trim() : "";
  const modeArgs = mapHarnessModeArgs(h, mode, { headless: false });

  switch (h) {
    case "claude":
      return {
        binary: process.env.X_HARNESS_CLAUDE_BIN || "claude",
        args: [
          ...(m ? ["--model", m] : []),
          ...(eff ? ["--effort", eff] : []),
          ...modeArgs,
          ...extraArgs,
          ...(prompt ? [prompt] : []),
        ],
      };
    case "agy":
      return {
        binary: process.env.X_HARNESS_AGY_BIN || "agy",
        args: [
          ...(m ? ["--model", m] : []),
          ...(eff ? ["--effort", eff] : []),
          ...modeArgs,
          ...extraArgs,
          ...(prompt ? ["-i", prompt] : []),
        ],
      };
    case "codex":
      return {
        binary: process.env.X_HARNESS_CODEX_BIN || "codex",
        args: [
          ...(m ? ["--model", m] : []),
          ...(eff ? ["-c", `model_reasoning_effort="${eff}"`] : []),
          ...modeArgs,
          ...extraArgs,
          ...(prompt ? [prompt] : []),
        ],
      };
    case "opencode":
      return {
        binary: process.env.X_HARNESS_OPENCODE_BIN || "opencode",
        args: [
          ...(m ? ["--model", m] : []),
          ...extraArgs,
          ...(prompt ? ["--prompt", prompt] : []),
        ],
      };
    case "cursor":
      return {
        binary: process.env.X_HARNESS_CURSOR_BIN || "cursor-agent",
        args: [
          ...(m ? ["--model", m] : []),
          ...extraArgs,
          ...(prompt ? [prompt] : []),
        ],
      };
    default:
      throw new Error(`Unsupported harness "${harness}".`);
  }
}

function realCwd(cwd) {
  const abs = resolve(cwd);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

export function resolveWorktreeTarget({ name, cwd = process.cwd() } = {}) {
  const cleanName = sanitizeSegment(name, 64);
  if (!cleanName) throw new Error("Worktree name is required.");
  // `<project>/main` is often a symlink to `branches/main`: without this the root is guessed wrong.
  const absCwd = realCwd(cwd);
  const git = detectGitContext(absCwd);
  const root = worktreeRootOf(absCwd, git.gitCommonDir);
  if (existsSync(join(root, "branches"))) {
    // In a `branches/` layout the repo is `branches/main`. A leftover checkout at the project root
    // has its own .git, and adding lanes from it would tie them to the wrong repo.
    const layoutMain = join(root, "branches", "main");
    const repoRoot = existsSync(join(layoutMain, ".git")) ? layoutMain : root;
    return { repoRoot, worktreeDir: join(root, "branches", cleanName), branch: `feature/${cleanName}` };
  }
  if (existsSync(join(root, ".worktrees"))) {
    return { repoRoot: root, worktreeDir: join(root, ".worktrees", cleanName), branch: `feature/${cleanName}` };
  }
  return {
    repoRoot: root,
    worktreeDir: join(dirname(root), `${basename(root)}-worktrees`, cleanName),
    branch: `feature/${cleanName}`,
  };
}

const RESERVED_WORKTREE_NAMES = new Set(["main", "master", "head", ".", ".."]);

export function ensureWorktree({
  name,
  cwd = process.cwd(),
  base = "main",
  dryRun = false,
  requireFresh = false,
  runner = spawnSync,
} = {}) {
  const rawName = String(name ?? "").trim();
  if (requireFresh && (rawName.includes("..") || rawName.includes("/") || rawName.includes("\\"))) {
    return { ok: false, created: false, reused: false, error: `Invalid isolated worktree name "${rawName}".` };
  }
  const cleanCheck = sanitizeSegment(rawName, 64);
  if (requireFresh && (!cleanCheck || RESERVED_WORKTREE_NAMES.has(cleanCheck))) {
    return {
      ok: false,
      created: false,
      reused: false,
      error: `Reserved worktree name "${rawName}" is not allowed for isolated delegation.`,
    };
  }
  const { repoRoot, worktreeDir, branch } = resolveWorktreeTarget({ name, cwd });
  if (existsSync(worktreeDir)) {
    if (requireFresh) {
      return {
        ok: false,
        created: false,
        reused: false,
        repoRoot,
        worktreeDir,
        branch,
        error: `Isolated worktree directory already exists: ${worktreeDir}`,
      };
    }
    return { ok: true, created: false, reused: true, repoRoot, worktreeDir, branch };
  }
  if (dryRun) {
    return { ok: true, created: true, reused: false, dry_run: true, repoRoot, worktreeDir, branch };
  }
  const branchCheck = runner("git", ["-C", repoRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branch}`], {
    encoding: "utf8",
  });
  const args =
    branchCheck.status === 0
      ? ["-C", repoRoot, "worktree", "add", worktreeDir, branch]
      : ["-C", repoRoot, "worktree", "add", "-b", branch, worktreeDir, base];
  const res = runner("git", args, { encoding: "utf8" });
  if (res.status !== 0) {
    return {
      ok: false,
      created: false,
      reused: false,
      repoRoot,
      worktreeDir,
      branch,
      error: (res.stderr || res.stdout || "git worktree add failed").trim(),
    };
  }
  return { ok: true, created: true, reused: false, repoRoot, worktreeDir, branch };
}

export const DELEGATE_ENV_KEYS = [
  "X_HARNESS_DELEGATE_TASK_ID",
  "X_HARNESS_DELEGATE_DEPTH",
  "X_HARNESS_PARENT_AGENT",
];

export function buildLaunchPlan({
  name,
  harness = "claude",
  role,
  workstream,
  permissionMode,
  cwd = process.cwd(),
  prompt,
  model,
  effort,
  mode,
  tmuxSession,
  detectTmux = true,
  preserveDelegateEnv = false,
  extraArgs = [],
} = {}) {
  const absCwd = resolve(cwd);
  const resolvedRole =
    role && VALID_ROLES.includes(role) ? role : inferRole(absCwd);
  // Qualified `<project>/<ws>` when the folder says so; a bare name given here passes
  // through and the session resolves it against the database when it starts.
  const resolvedWs =
    workstream !== undefined && workstream !== null
      ? cleanWorkstreamKey(workstream)
      : inferWorkstreamKey(absCwd);
  const resolvedName =
    sanitizeSegment(
      name ||
        `${harness}-${workstreamBare(resolvedWs) || resolvedRole}${resolvedRole === "coordinator" ? "-coord" : ""}`,
      40
    ) || `${harness}-session`;

  const starterPrompt = buildStarterPrompt({
    name: resolvedName,
    role: resolvedRole,
    workstream: resolvedWs,
    customPrompt: prompt,
  });

  const resolvedModel = model ? String(model).trim() || null : null;
  const resolvedEffort = effort ? String(effort).trim() || null : null;
  const resolvedMode =
    (mode ? String(mode).trim() : "") || (permissionMode ? String(permissionMode).trim() : "") || null;
  const resolvedCeiling = normalizeCanonicalCeiling(resolvedMode);

  const cmd = buildHarnessCommand({
    harness,
    prompt: starterPrompt,
    model: resolvedModel,
    effort: resolvedEffort,
    mode: resolvedMode,
    extraArgs,
  });

  const env = {
    X_HARNESS_HARNESS: harness,
    X_HARNESS_NAME: resolvedName,
    X_HARNESS_ROLE: resolvedRole,
    ...(resolvedWs ? { X_HARNESS_WORKSTREAM: resolvedWs } : {}),
    ...(resolvedCeiling ? { X_HARNESS_PERMISSION_MODE: resolvedCeiling } : {}),
  };

  const unsetEnv = preserveDelegateEnv ? [] : [...DELEGATE_ENV_KEYS];
  const unsetPrefix = unsetEnv.length ? `env ${unsetEnv.map((k) => `-u ${k}`).join(" ")} ` : "";
  const envPrefix = Object.entries(env)
    .map(([k, v]) => `${k}=${shellQuote(v)}`)
    .join(" ");
  const shellCommand = `${unsetPrefix}${envPrefix} ${shellQuote(cmd.binary)}${
    cmd.args.length ? ` ${cmd.args.map(shellQuote).join(" ")}` : ""
  }`;

  const windowTitle = buildWindowTitle({
    name: resolvedName,
    role: resolvedRole,
    workstream: resolvedWs,
  });

  const targetSession =
    tmuxSession !== undefined
      ? tmuxSession || null
      : process.env.X_HARNESS_TMUX_SESSION ||
        process.env.INBOX_SESSION ||
        (detectTmux ? detectCurrentTmuxSession() : null);
  const tmuxArgs = targetSession
    ? ["new-window", "-P", "-F", "#{pane_id}", "-t", targetSession, "-n", windowTitle, "-c", absCwd, shellCommand]
    : null;
  // agy: type /remote-control once the starter prompt shows (see agy-remote-control.mjs).
  const remoteControl = harness === "agy" && agyRemoteControlEnabled();

  return {
    name: resolvedName,
    harness,
    role: resolvedRole,
    workstream: resolvedWs,
    model: resolvedModel,
    effort: resolvedEffort,
    mode: resolvedMode,
    emoji: resolvedWs ? workstreamEmoji(resolvedWs) : null,
    cwd: absCwd,
    window_title: windowTitle,
    env,
    unset_env: unsetEnv,
    binary: cmd.binary,
    args: cmd.args,
    shell_command: shellCommand,
    tmux_session: targetSession,
    tmux_args: tmuxArgs,
    remote_control: remoteControl,
    remote_control_wait_for: remoteControl ? promptMarker(starterPrompt) : null,
  };
}

function maxTabPanes() {
  const n = Number.parseInt(process.env.X_HARNESS_TMUX_MAX_PANES ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? n : 3;
}

/**
 * Where a builder should open in its tmux session, so a workstream's sessions sit
 * together: a pane in the workstream's coordinator tab, then in "<ws> builders N"
 * tabs right after it, at most X_HARNESS_TMUX_MAX_PANES (default 3) sessions a tab,
 * plus one pane more when a leftover shell holds a place.
 * Under iTerm's tmux integration a tmux window is a tab, and a pane added to a tab
 * is already in that tab's iTerm window and tab group; a new tmux window is not.
 * Returns null when the plan is not a builder's, the workstream has no coordinator
 * tab, or its bare name is shared with another project (plan.tmux_shared_name): the
 * session then gets a window of its own, as before.
 */
export function findTmuxPlacement(plan, runner = spawnSync) {
  const ws = workstreamBare(plan.workstream)?.toLowerCase();
  if (plan.role !== "builder" || !ws || !plan.tmux_session) return null;
  // Another project has a workstream of this name: tab titles can't say whose tab is whose.
  if (plan.tmux_shared_name) return null;
  const opts = { encoding: "utf8" };
  const list = runner("tmux", ["list-windows", "-t", plan.tmux_session, "-F", "#{window_id}\t#{window_panes}\t#{window_name}"], opts);
  if (list.status !== 0) return null;
  const clean = (text) => text.toLowerCase().replace(/^[^\p{L}\p{N}]+/u, "");
  // A tab holding a "<ws>-coord" pane is that workstream's coordinator tab, whatever the
  // tab is called; a tab with no such pane counts by its name, "<ws> Coordinator".
  // <ws> may hold ".", "_" and "-" (chat-auth-coord is chat-auth's coordinator).
  const coordOf = new Map();
  // Leftover shells: a pane titled user@host, or untitled.
  const shells = new Map();
  const paneList = runner("tmux", ["list-panes", "-s", "-t", plan.tmux_session, "-F", "#{window_id}\t#{pane_title}"], opts);
  for (const line of String(paneList?.stdout || "").split("\n")) {
    const [id, ...title] = line.split("\t");
    if (!id) continue;
    if (!title.join("").trim() || title.join("").includes("@")) shells.set(id, (shells.get(id) || 0) + 1);
    const m = clean(title.join("\t")).replace(/^feature\//, "").match(/^([\p{L}\p{N}._-]+?)-coord(?![\p{L}\p{N}._-])/u);
    if (m && !coordOf.has(id)) coordOf.set(id, m[1]);
  }
  const tabs = [];
  let top = 0;
  for (const line of String(list.stdout).split("\n")) {
    const [id, panes, ...rest] = line.split("\t");
    const name = clean(rest.join("\t"));
    const n = name.startsWith(`${ws} builders `) ? name.slice(ws.length + 10) : "";
    const builders = !coordOf.has(id) && /^\d+$/.test(n);
    const coordinator = coordOf.has(id) ? coordOf.get(id) === ws : name === `${ws} coordinator`;
    if (!coordinator && !builders) continue;
    tabs.push({ id, panes: Number(panes), shells: shells.get(id) || 0 });
    if (builders) top = Math.max(top, Number(n));
  }
  if (!tabs.length) return null;
  const max = maxTabPanes();
  const emoji = workstreamEmoji(plan.workstream);
  return {
    // Tabs with room, in tab order; each is tried until one takes the split. A leftover
    // shell doesn't use up a place, but only one extra pane fits. A cap of 1 means no
    // splits at all, leftover shell or not.
    split: max === 1 ? [] : tabs.filter((t) => t.panes - t.shells < max && t.panes <= max).map((t) => t.id),
    after: tabs[tabs.length - 1].id,
    title: `${emoji} ${ws} builders ${top + 1}`.trim(),
  };
}

const TMUX_LOCK_STALE_MS = 10_000;
const TMUX_LOCK_WAIT_MS = 5_000;

/**
 * Runs fn holding a lock file for the tmux session, so two launches at once can't
 * both find the same free place in a tab and overfill it. A lock older than 10s was
 * left by a launch that died; after 5s of waiting the launch goes ahead without it.
 */
function withTmuxPlacementLock(session, fn) {
  const file = join(tmpdir(), `x-harness-tmux-${String(session).replace(/[^a-zA-Z0-9_.-]+/g, "_")}.lock`);
  const deadline = Date.now() + TMUX_LOCK_WAIT_MS;
  let held = false;
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: "wx" });
      held = true;
      break;
    } catch {
      // held by another launch, or the temp dir is not writable
    }
    try {
      if (Date.now() - statSync(file).mtimeMs > TMUX_LOCK_STALE_MS) {
        rmSync(file, { force: true });
        continue;
      }
    } catch {
      // released meanwhile
    }
    if (Date.now() >= deadline) break;
    sleepSyncMs(25);
  }
  try {
    return fn();
  } finally {
    if (held) {
      try {
        rmSync(file, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

function placeInTmux(plan) {
  if (plan.role !== "builder" || !plan.tmux_session || plan.tmux_shared_name) return null;
  return withTmuxPlacementLock(plan.tmux_session, () => placeInTmuxLocked(plan));
}

function placeInTmuxLocked(plan) {
  const placement = findTmuxPlacement(plan);
  if (!placement) return null;
  for (const windowId of placement.split) {
    const panes = spawnSync("tmux", ["list-panes", "-t", windowId, "-F", "#{pane_id}"], { encoding: "utf8" });
    const last = String(panes.stdout || "").trim().split("\n").pop();
    if (panes.status !== 0 || !last) continue;
    // -d: the coordinator's tab keeps its active pane. A tab too small for another pane refuses the split.
    const res = spawnSync(
      "tmux",
      ["split-window", "-d", "-h", "-P", "-F", "#{pane_id}", "-t", last, "-c", plan.cwd, plan.shell_command],
      { encoding: "utf8" }
    );
    if (res.status !== 0) continue;
    spawnSync("tmux", ["select-layout", "-t", windowId, "even-horizontal"]);
    return { placed: "pane", pane: String(res.stdout).trim() };
  }
  const res = spawnSync(
    "tmux",
    ["new-window", "-a", "-P", "-F", "#{pane_id}", "-t", placement.after, "-n", placement.title, "-c", plan.cwd, plan.shell_command],
    { encoding: "utf8" }
  );
  if (res.status !== 0) return null;
  return { placed: "tab", pane: String(res.stdout).trim(), title: placement.title };
}

export function executeLaunch(plan, { dryRun = false, useTmux = Boolean(plan.tmux_session) } = {}) {
  if (dryRun) {
    return { ok: true, dry_run: true, launched: false, plan };
  }

  if (useTmux && plan.tmux_args) {
    const check = spawnSync("tmux", ["has-session", "-t", plan.tmux_session], { encoding: "utf8" });
    if (check.status !== 0) {
      return {
        ok: false,
        launched: false,
        error: `tmux session "${plan.tmux_session}" does not exist.`,
        plan,
      };
    }
    const placed = placeInTmux(plan);
    let pane = placed?.pane;
    if (!placed) {
      const res = spawnSync("tmux", plan.tmux_args, { encoding: "utf8" });
      if (res.status !== 0) {
        return {
          ok: false,
          launched: false,
          error: (res.stderr || `tmux exited with status ${res.status}`).trim(),
          plan,
        };
      }
      pane = String(res.stdout).trim();
    }
    if (plan.remote_control) {
      spawnRemoteControlWaiter({ pane, waitFor: plan.remote_control_wait_for });
    }
    // A pane joins a tab that keeps its own name (the coordinator's is how it is found).
    if (placed?.placed !== "pane") {
      spawnSync("tmux", ["set-window-option", "-t", pane, "automatic-rename", "off"]);
    }
    return {
      ok: true,
      dry_run: false,
      launched: true,
      mode: "tmux",
      placed: placed?.placed ?? "tab",
      tab_title: placed ? placed.title ?? null : plan.window_title,
      plan,
    };
  }

  const directEnv = { ...process.env, ...plan.env };
  for (const key of plan.unset_env || []) {
    delete directEnv[key];
  }
  if (plan.remote_control && process.env.TMUX_PANE) {
    spawnRemoteControlWaiter({ pane: process.env.TMUX_PANE, waitFor: plan.remote_control_wait_for });
  }
  const res = spawnSync(plan.binary, plan.args, {
    cwd: plan.cwd,
    env: directEnv,
    stdio: "inherit",
  });
  return {
    ok: res.status === 0,
    dry_run: false,
    launched: true,
    mode: "direct",
    exit_code: res.status ?? 1,
    plan,
  };
}
