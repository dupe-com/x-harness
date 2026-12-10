/**
 * Cross-harness session launcher (`x-harness launch`):
 * Builds and optionally spawns an agent session for any supported harness
 * (`claude`, `agy`, `codex`, `opencode`, `cursor`) with consistent role/workstream
 * env vars, deterministic emoji tmux window titles, and starter prompts.
 */

import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { agyRemoteControlEnabled, promptMarker, spawnRemoteControlWaiter } from "./agy-remote-control.mjs";
import { sanitizeSegment } from "./core.mjs";
import {
  cleanWorkstreamKey,
  detectGitContext,
  inferRole,
  inferWorkstreamKey,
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
    const res = spawnSync("tmux", plan.tmux_args, { encoding: "utf8" });
    if (res.status !== 0) {
      return {
        ok: false,
        launched: false,
        error: (res.stderr || `tmux exited with status ${res.status}`).trim(),
        plan,
      };
    }
    if (plan.remote_control) {
      spawnRemoteControlWaiter({ pane: String(res.stdout).trim(), waitFor: plan.remote_control_wait_for });
    }
    spawnSync("tmux", [
      "set-window-option",
      "-t",
      `${plan.tmux_session}:${plan.window_title}`,
      "automatic-rename",
      "off",
    ]);
    return { ok: true, dry_run: false, launched: true, mode: "tmux", plan };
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
