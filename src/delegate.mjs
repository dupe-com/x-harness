/**
 * Headless one-shot cross-model/cross-harness delegation (`inbox_delegate`):
 * Spawns a fresh, isolated child invocation of any supported harness
 * (`agy`, `claude`, `codex`, `opencode`, `cursor`) with monotonic permission
 * ceiling enforcement, optional git worktree isolation, idempotency keys,
 * `executed_model` reporting, and automatic inbox delivery on completion.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import {
  assertPermissionCeiling,
  isPidAlive,
  normalizeIdempotencyKey,
  normalizePermissionMode,
  sanitizeSegment,
} from "./core.mjs";
import { ensureWorktree, mapHarnessModeArgs, VALID_HARNESSES } from "./launcher.mjs";
import { findUniqueTerminalTargetForHarness, nudgeTerminalTarget } from "./wake.mjs";
import { findTmuxPaneByPid, findUniqueTmuxPaneForHarness } from "./workstream.mjs";

const MAX_CAPTURE_BYTES = 256 * 1024;
const MAX_WAIT_SECONDS = 110;
const DEFAULT_WAIT_SECONDS = 45;
const DEFAULT_MAX_CONCURRENT_DELEGATES = 4;
const DEFAULT_MAX_DELEGATE_DEPTH = 1;

const activeChildPids = new Set();

function killChildTree(pid, signal = "SIGTERM") {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return true;
    } catch {
      // Fallback to direct PID if child is not a process group leader
    }
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export function cleanupActiveDelegations() {
  for (const pid of [...activeChildPids]) {
    killChildTree(pid, "SIGTERM");
    activeChildPids.delete(pid);
  }
}

export const DELEGATE_RUNNING_NEXT =
  "Completion will deliver the result to your inbox and wake you. Do not poll inbox_delegate_status in a loop; continue other work or end your turn.";

export const DELEGATE_DONE_NEXT =
  "Delegated task finished and result is delivered. Review the output and continue.";

/**
 * Resolve effective child permission_mode:
 * - Unset caller ceiling defaults to 'ask' (never unrestricted).
 * - Omitted requestedMode defaults to 'plan' (safe read-only for headless runs).
 * - Rejects any request strictly broader than caller's ceiling.
 * - Requires explicit X_HARNESS_ALLOW_FULL_DELEGATE=1 env opt-in for 'full'.
 */
export function resolveDelegatedPermissionMode(callerMode, requestedMode, { env = process.env } = {}) {
  const caller = normalizePermissionMode(callerMode) ?? "ask";
  const requested = normalizePermissionMode(requestedMode);
  const effective = requested ?? "plan";
  assertPermissionCeiling(caller, effective, "inbox_delegate");
  if (effective === "full" && env?.X_HARNESS_ALLOW_FULL_DELEGATE !== "1") {
    throw new Error(
      'Permission escalation denied for inbox_delegate: permission_mode "full" requires explicit X_HARNESS_ALLOW_FULL_DELEGATE=1 opt-in.'
    );
  }
  return effective;
}

/**
 * Build the headless/non-interactive CLI binary & arguments for a delegated task.
 */
export function buildDelegateCommand({
  harness,
  task,
  model,
  effort,
  permissionMode = "plan",
  extraArgs = [],
} = {}) {
  const h = String(harness || "").trim().toLowerCase();
  if (!VALID_HARNESSES.includes(h)) {
    throw new Error(
      `Unsupported delegate harness "${harness}". Expected one of: ${VALID_HARNESSES.join(", ")}.`
    );
  }
  const cleanTask = String(task ?? "").trim();
  if (!cleanTask) {
    throw new Error("Delegated 'task' prompt cannot be empty.");
  }
  const mode = normalizePermissionMode(permissionMode) ?? "plan";
  const cleanModel = model ? String(model).trim() : null;
  const cleanEffort = effort ? String(effort).trim() : null;
  const modeArgs = mapHarnessModeArgs(h, mode, { headless: true });

  switch (h) {
    case "agy": {
      // Guard leading '-' so agy's flag parser never treats the prompt as a CLI flag
      const agyTask = cleanTask.startsWith("-") ? ` ${cleanTask}` : cleanTask;
      const args = ["-p", agyTask, "--output-format", "json"];
      if (cleanModel) args.push("--model", cleanModel);
      if (cleanEffort) args.push("--effort", cleanEffort);
      args.push(...modeArgs, ...extraArgs);
      return { binary: process.env.X_HARNESS_AGY_BIN || "agy", args };
    }
    case "claude": {
      const args = ["-p", "--output-format", "json"];
      if (cleanModel) args.push("--model", cleanModel);
      if (cleanEffort) args.push("--effort", cleanEffort);
      args.push(...modeArgs, ...extraArgs, "--", cleanTask);
      return { binary: process.env.X_HARNESS_CLAUDE_BIN || "claude", args };
    }
    case "codex": {
      const args = ["exec"];
      if (cleanModel) args.push("--model", cleanModel);
      if (cleanEffort) args.push("-c", `model_reasoning_effort="${cleanEffort}"`);
      args.push(...modeArgs, ...extraArgs, "--", cleanTask);
      return { binary: process.env.X_HARNESS_CODEX_BIN || "codex", args };
    }
    case "opencode": {
      const args = ["run"];
      if (cleanModel) args.push("--model", cleanModel);
      args.push(...extraArgs, "--", cleanTask);
      return { binary: process.env.X_HARNESS_OPENCODE_BIN || "opencode", args };
    }
    case "cursor": {
      const args = [];
      if (cleanModel) args.push("--model", cleanModel);
      args.push("-p", ...extraArgs, "--", cleanTask);
      return { binary: process.env.X_HARNESS_CURSOR_BIN || "cursor-agent", args };
    }
    default:
      throw new Error(`Unsupported delegate harness "${harness}".`);
  }
}

/**
 * Parse structured JSON output from headless harness runs (Claude, Antigravity)
 * to extract clean result text and the actual executed model when reported,
 * falling back cleanly to trimmed stdout for plain-text harnesses.
 */
export function parseDelegateOutput(harness, stdoutText, requestedModel = null) {
  const raw = String(stdoutText ?? "").trim();
  if (!raw) {
    return { resultText: "", executedModel: requestedModel || null };
  }

  // Try full JSON payload first, then last JSON line (for harnesses emitting NDJSON/logs before final JSON)
  const candidates = [raw];
  const lastLine = raw.split(/\r?\n/).filter((l) => l.trim()).pop();
  if (lastLine && lastLine !== raw && lastLine.trim().startsWith("{")) {
    candidates.push(lastLine.trim());
  }

  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") {
        let text = null;
        if (typeof parsed.result === "string") text = parsed.result;
        else if (typeof parsed.response === "string") text = parsed.response;
        else if (typeof parsed.text === "string") text = parsed.text;
        else if (typeof parsed.output === "string") text = parsed.output;
        else if (typeof parsed.message === "string") text = parsed.message;

        let executedModel = null;
        if (typeof parsed.executed_model === "string" && parsed.executed_model.trim()) {
          executedModel = parsed.executed_model.trim();
        } else if (typeof parsed.model === "string" && parsed.model.trim()) {
          executedModel = parsed.model.trim();
        } else if (parsed.modelUsage && typeof parsed.modelUsage === "object") {
          const keys = Object.keys(parsed.modelUsage);
          if (keys.length > 0) executedModel = keys[0];
        }

        if (text !== null || executedModel !== null) {
          return {
            resultText: (text ?? raw).trim(),
            executedModel: executedModel || requestedModel || null,
          };
        }
      }
    } catch {
      // Not valid JSON — fall through to plain text
    }
  }

  return { resultText: raw, executedModel: requestedModel || null };
}

function appendCapped(buf, chunk) {
  if (buf.truncated) return;
  const str = String(chunk);
  if (Buffer.byteLength(buf.text, "utf8") + Buffer.byteLength(str, "utf8") > MAX_CAPTURE_BYTES) {
    const remaining = Math.max(0, MAX_CAPTURE_BYTES - Buffer.byteLength(buf.text, "utf8"));
    buf.text += Buffer.from(str, "utf8").subarray(0, remaining).toString("utf8");
    buf.truncated = true;
    return;
  }
  buf.text += str;
}

function formatDelegationRow(row, { includeOutput = true } = {}) {
  const workState = row.status === "running" ? "working" : "result_available";
  const out = {
    task_id: row.id,
    parent: row.parent_name,
    thread_id: row.thread_id || null,
    harness: row.target_harness,
    requested_model: row.requested_model || null,
    executed_model: row.executed_model || null,
    permission_mode: row.permission_mode,
    isolation: row.isolation,
    cwd: row.cwd,
    worktree_dir: row.worktree_dir || null,
    branch: row.branch || null,
    status: row.status,
    work_state: workState,
    exit_code: row.exit_code ?? null,
    pid: row.pid ?? null,
    started_at: row.started_at,
    started_iso: new Date(row.started_at).toISOString(),
    completed_at: row.completed_at ?? null,
    completed_iso: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    delivered_at: row.delivered_at ?? null,
    ...(row.idempotency_key ? { idempotency_key: row.idempotency_key } : {}),
    next: row.status === "running" ? DELEGATE_RUNNING_NEXT : DELEGATE_DONE_NEXT,
  };
  if (includeOutput) {
    if (row.result_text !== null && row.result_text !== undefined) out.result_text = row.result_text;
    if (row.error_text !== null && row.error_text !== undefined) out.error_text = row.error_text;
  }
  return out;
}

function deliverCompletionToParent(db, row, { resultText, errorText, status, executedModel }) {
  const now = Date.now();
  const threadId = row.thread_id || `delegate-${row.id}`;
  const modelLabel = executedModel || row.requested_model || row.target_harness;
  const summary =
    status === "completed"
      ? (resultText || "(empty output)").slice(0, 8000)
      : `Failed (exit ${row.exit_code ?? "?"}): ${(errorText || resultText || "unknown error").slice(0, 4000)}`;
  const body =
    `[delegate:${status}] task_id=${row.id} harness=${row.target_harness} model=${modelLabel}` +
    `${row.worktree_dir ? ` worktree=${row.worktree_dir}` : ""}\n\n${summary}`;

  db.run(
    `INSERT INTO messages (
       thread_id, from_name, from_harness, to_name, subject, body, priority,
       deliver_mode, request_id, created_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, 'wake_idle', ?, ?)`,
    threadId,
    `delegate-${row.target_harness}`,
    row.target_harness,
    row.parent_name,
    `Delegated task ${row.id} ${status} (${modelLabel})`,
    body,
    status === "failed" ? "urgent" : "normal",
    `delegate:${row.id}`,
    now
  );

  // Wake parent if idle in tmux and not already actively waiting/watching
  if (process.env.X_HARNESS_NO_AUTO_WAKE === "1") return;
  const parent = db.get(
    "SELECT name, harness, cwd, pid, tmux_target, terminal_target, watcher_pid, last_nudged_at, attention, attention_at FROM agents WHERE name = ?",
    row.parent_name
  );
  if (!parent || !isPidAlive(parent.pid)) return;
  if (parent.watcher_pid && isPidAlive(parent.watcher_pid)) return;
  let parentTmuxTarget = parent.tmux_target || null;
  let parentTerminalTarget = parent.terminal_target || null;
  if (!parentTmuxTarget && !parentTerminalTarget && parent.pid) {
    let candidate = findTmuxPaneByPid({ harness: parent.harness, pid: parent.pid });
    if (!candidate && String(parent.harness || "").toLowerCase() === "codex" && parent.cwd) {
      const peers = db
        .all("SELECT name, pid FROM agents WHERE harness = 'codex' AND cwd = ?", parent.cwd)
        .filter((r) => isPidAlive(r.pid) && r.name !== parent.name);
      if (peers.length === 0) {
        candidate = findUniqueTmuxPaneForHarness({ harness: "codex", cwd: parent.cwd });
      }
    }
    if (candidate) {
      const holder = db
        .all("SELECT name, pid FROM agents WHERE tmux_target = ?", candidate)
        .find((r) => isPidAlive(r.pid) && r.name !== parent.name);
      if (!holder) {
        parentTmuxTarget = candidate;
        try {
          db.run("UPDATE agents SET tmux_target = ? WHERE name = ? AND tmux_target IS NULL", candidate, parent.name);
        } catch {
          // Best-effort backfill
        }
      }
    } else if (String(parent.harness || "").toLowerCase() === "codex" && parent.cwd) {
      const peers = db
        .all("SELECT name, pid FROM agents WHERE harness = 'codex' AND cwd = ?", parent.cwd)
        .filter((r) => isPidAlive(r.pid) && r.name !== parent.name);
      if (peers.length === 0) {
        const termCandidate = findUniqueTerminalTargetForHarness({ harness: "codex", cwd: parent.cwd });
        if (termCandidate) {
          const holder = db
            .all("SELECT name, pid FROM agents WHERE terminal_target = ?", termCandidate)
            .find((r) => isPidAlive(r.pid) && r.name !== parent.name);
          if (!holder) {
            parentTerminalTarget = termCandidate;
            try {
              db.run(
                "UPDATE agents SET terminal_target = ? WHERE name = ? AND terminal_target IS NULL",
                termCandidate,
                parent.name
              );
            } catch {
              // Best-effort backfill
            }
          }
        }
      }
    }
  }
  if (!parentTmuxTarget && !parentTerminalTarget) return;
  if (parent.last_nudged_at && now - parent.last_nudged_at < 5000) return;

  const nudge = nudgeTerminalTarget({
    tmuxTarget: parentTmuxTarget,
    terminalTarget: parentTerminalTarget,
    nudgeText: "Check x-harness inbox",
    attention: parent.attention ?? null,
    attentionAt: parent.attention_at ?? null,
    harness: parent.harness ?? null,
    pid: parent.pid ?? null,
    now,
  });
  if (nudge.nudged) {
    db.run("UPDATE agents SET last_nudged_at = ? WHERE name = ?", now, parent.name);
  }
}

/**
 * Start a headless one-shot delegated task in another harness/model.
 */
export async function startDelegation(
  db,
  session,
  {
    harness,
    task,
    model,
    effort,
    isolation = "shared",
    worktreeName,
    base = "HEAD",
    cwd,
    permissionMode,
    mode = "async",
    timeoutSeconds = DEFAULT_WAIT_SECONDS,
    idempotencyKey,
    threadId,
    extraArgs = [],
  } = {},
  { spawner = spawn, worktreeRunner = spawnSync, killOnTimeout = false } = {}
) {
  const cleanHarness = String(harness || "").trim().toLowerCase();
  const cleanTask = String(task ?? "").trim();
  const cleanIsolation = String(isolation || "shared").trim().toLowerCase();
  if (cleanIsolation !== "shared" && cleanIsolation !== "worktree") {
    throw new Error(`Invalid isolation "${isolation}". Expected "shared" or "worktree".`);
  }
  const cleanMode = String(mode || "async").trim().toLowerCase();
  if (cleanMode !== "async" && cleanMode !== "wait") {
    throw new Error(`Invalid mode "${mode}". Expected "async" or "wait".`);
  }

  const cleanIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);

  if (cleanIdempotencyKey) {
    const existing = db.get(
      "SELECT * FROM delegations WHERE parent_name = ? AND idempotency_key = ? LIMIT 1",
      session.name,
      cleanIdempotencyKey
    );
    if (existing) {
      return {
        ...formatDelegationRow(existing, { includeOutput: true }),
        deduplicated: true,
      };
    }
  }

  // Enforce nesting depth guard (prevents recursive delegation fork-bombs)
  const currentDepth = Number(
    process.env.X_HARNESS_DELEGATE_DEPTH ?? (process.env.X_HARNESS_DELEGATE_TASK_ID ? 1 : 0)
  );
  const maxDepth = Number(process.env.X_HARNESS_MAX_DELEGATE_DEPTH ?? DEFAULT_MAX_DELEGATE_DEPTH);
  if (Number.isFinite(currentDepth) && Number.isFinite(maxDepth) && currentDepth >= maxDepth) {
    throw new Error(
      `Nested delegation denied: current depth ${currentDepth} reached max allowed depth ${maxDepth}.`
    );
  }

  // Enforce monotonic permission ceiling before creating any worktree or spawning anything
  const effectivePermission = resolveDelegatedPermissionMode(session.permissionMode, permissionMode);

  // Enforce per-session concurrent running delegation cap (reconciling stale PIDs first)
  const maxConcurrent = Math.max(
    1,
    Number(process.env.X_HARNESS_MAX_CONCURRENT_DELEGATES || DEFAULT_MAX_CONCURRENT_DELEGATES)
  );
  const runningRows = db
    .all("SELECT * FROM delegations WHERE parent_name = ? AND status = 'running'", session.name)
    .map((r) => reconcileRunningRow(db, r))
    .filter((r) => r && r.status === "running");
  if (runningRows.length >= maxConcurrent) {
    throw new Error(
      `Concurrent delegation limit reached (${runningRows.length}/${maxConcurrent} running for "${session.name}"). Wait for running tasks or cancel one via inbox_delegate_cancel.`
    );
  }

  // Validate command construction early so invalid harness/empty task fails cleanly
  const cmd = buildDelegateCommand({
    harness: cleanHarness,
    task: cleanTask,
    model,
    effort,
    permissionMode: effectivePermission,
    extraArgs,
  });

  const taskId = `del-${randomBytes(4).toString("hex")}`;
  const resolvedThreadId = threadId?.trim() || `delegate-${taskId}`;
  const baseCwd = resolve(cwd || session.cwd || process.cwd());

  let runCwd = baseCwd;
  let worktreeDir = null;
  let branch = null;

  if (cleanIsolation === "worktree") {
    const wtSlug = sanitizeSegment(worktreeName || taskId, 48) || taskId;
    const wt = ensureWorktree({
      name: wtSlug,
      cwd: baseCwd,
      base,
      requireFresh: true,
      runner: worktreeRunner,
    });
    if (!wt.ok) {
      throw new Error(`Failed to prepare isolated worktree: ${wt.error}`);
    }
    runCwd = wt.worktreeDir;
    worktreeDir = wt.worktreeDir;
    branch = wt.branch;
  }

  const now = Date.now();
  db.run(
    `INSERT INTO delegations (
       id, parent_name, parent_harness, thread_id, idempotency_key,
       target_harness, requested_model, permission_mode, isolation,
       cwd, worktree_dir, branch, task, status, started_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`,
    taskId,
    session.name,
    session.harness,
    resolvedThreadId,
    cleanIdempotencyKey,
    cleanHarness,
    model ? String(model).trim() : null,
    effectivePermission,
    cleanIsolation,
    runCwd,
    worktreeDir,
    branch,
    cleanTask,
    now
  );

  const childEnv = {
    ...process.env,
    X_HARNESS_HARNESS: cleanHarness,
    X_HARNESS_ROLE: "builder",
    X_HARNESS_PERMISSION_MODE: effectivePermission,
    X_HARNESS_DELEGATE_TASK_ID: taskId,
    X_HARNESS_DELEGATE_DEPTH: String(currentDepth + 1),
    X_HARNESS_PARENT_AGENT: session.name,
  };
  delete childEnv.X_HARNESS_NAME;

  let child;
  try {
    child = spawner(cmd.binary, cmd.args, {
      cwd: runCwd,
      env: childEnv,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    const failedAt = Date.now();
    db.run(
      "UPDATE delegations SET status = 'failed', error_text = ?, completed_at = ? WHERE id = ?",
      errMsg,
      failedAt,
      taskId
    );
    throw new Error(`Failed to spawn delegated ${cleanHarness} process: ${errMsg}`);
  }

  if (child.pid) {
    activeChildPids.add(child.pid);
    db.run("UPDATE delegations SET pid = ? WHERE id = ?", child.pid, taskId);
  }

  const stdoutBuf = { text: "", truncated: false };
  const stderrBuf = { text: "", truncated: false };
  child.stdout?.setEncoding?.("utf8");
  child.stderr?.setEncoding?.("utf8");
  child.stdout?.on("data", (chunk) => appendCapped(stdoutBuf, chunk));
  child.stderr?.on("data", (chunk) => appendCapped(stderrBuf, chunk));

  // In 'wait' mode, suppress redundant inbox delivery unless the wait times out.
  let suppressInboxDelivery = cleanMode === "wait";

  const completionPromise = new Promise((resolveDone) => {
    let settled = false;
    const finalize = (exitCode, spawnErr = null) => {
      if (settled) return;
      settled = true;
      if (child.pid) activeChildPids.delete(child.pid);
      try {
        const doneAt = Date.now();
        const parsed = parseDelegateOutput(cleanHarness, stdoutBuf.text, model ? String(model).trim() : null);
        const current = db.get("SELECT * FROM delegations WHERE id = ?", taskId);
        if (!current || current.status === "cancelled") {
          resolveDone(current);
          return;
        }

        const finalStatus = spawnErr || exitCode !== 0 ? "failed" : "completed";
        const errText = spawnErr
          ? String(spawnErr.message || spawnErr)
          : finalStatus === "failed"
            ? (stderrBuf.text.trim() || parsed.resultText || `Process exited with code ${exitCode}`)
            : stderrBuf.text.trim() || null;

        db.run(
          `UPDATE delegations
           SET status = ?, exit_code = ?, result_text = ?, error_text = ?,
               executed_model = ?, completed_at = ?
           WHERE id = ? AND status = 'running'`,
          finalStatus,
          exitCode ?? 1,
          parsed.resultText || null,
          errText,
          parsed.executedModel,
          doneAt,
          taskId
        );

        const updated = db.get("SELECT * FROM delegations WHERE id = ?", taskId);
        if (updated && !suppressInboxDelivery) {
          try {
            deliverCompletionToParent(db, updated, {
              resultText: parsed.resultText,
              errorText: errText,
              status: finalStatus,
              executedModel: parsed.executedModel,
            });
          } catch {
            // Best-effort inbox notification
          }
        }
        resolveDone(updated);
      } catch {
        // Parent DB handle may have already closed (e.g. after cancel/shutdown)
        resolveDone(null);
      }
    };

    child.on("error", (err) => finalize(1, err));
    child.on("close", (code) => finalize(code ?? 0, null));
  });

  if (cleanMode === "wait") {
    const cappedSec = Math.max(1, Math.min(Number(timeoutSeconds) || DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS));
    let timer;
    const raceResult = await Promise.race([
      completionPromise.then((row) => ({ timedOut: false, row })),
      new Promise((resolveTimeout) => {
        timer = setTimeout(() => {
          suppressInboxDelivery = false;
          resolveTimeout({ timedOut: true, row: null });
        }, cappedSec * 1000);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);

    if (!raceResult.timedOut && raceResult.row) {
      const deliveredAt = Date.now();
      db.run("UPDATE delegations SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ?", deliveredAt, taskId);
      const fresh = db.get("SELECT * FROM delegations WHERE id = ?", taskId);
      return {
        ...formatDelegationRow(fresh, { includeOutput: true }),
        deduplicated: false,
        timed_out: false,
      };
    }

    if (killOnTimeout) {
      if (child.pid) {
        killChildTree(child.pid, "SIGTERM");
        activeChildPids.delete(child.pid);
      }
      child.stdout?.destroy?.();
      child.stderr?.destroy?.();
      child.unref?.();
      const timedOutAt = Date.now();
      db.run(
        "UPDATE delegations SET status = 'failed', error_text = 'Delegated task timed out in one-shot call mode.', completed_at = ? WHERE id = ? AND status = 'running'",
        timedOutAt,
        taskId
      );
      const failedRow = db.get("SELECT * FROM delegations WHERE id = ?", taskId);
      return {
        ...formatDelegationRow(failedRow, { includeOutput: true }),
        work_state: "timed_out",
        next: "Delegated task timed out and was stopped. Retry with a higher timeout_seconds or run asynchronously via MCP.",
        deduplicated: false,
        timed_out: true,
      };
    }

    // Timed out while waiting — child keeps running in background; completion will deliver to inbox
    const runningRow = db.get("SELECT * FROM delegations WHERE id = ?", taskId);
    return {
      ...formatDelegationRow(runningRow, { includeOutput: false }),
      deduplicated: false,
      timed_out: true,
      next: DELEGATE_RUNNING_NEXT,
    };
  }

  // Async mode: return immediately
  const runningRow = db.get("SELECT * FROM delegations WHERE id = ?", taskId);
  return {
    ...formatDelegationRow(runningRow, { includeOutput: false }),
    deduplicated: false,
  };
}

function reconcileRunningRow(db, row) {
  if (!row || row.status !== "running") return row;
  const staleNoPid = !row.pid && Date.now() - Number(row.started_at || 0) > 60_000;
  if ((row.pid && !isPidAlive(row.pid)) || staleNoPid) {
    const now = Date.now();
    db.run(
      `UPDATE delegations
       SET status = 'failed', error_text = COALESCE(error_text, 'Delegated process is no longer alive.'),
           completed_at = COALESCE(completed_at, ?)
       WHERE id = ? AND status = 'running'`,
      now,
      row.id
    );
    return db.get("SELECT * FROM delegations WHERE id = ?", row.id);
  }
  return row;
}

export function getDelegationStatus(
  db,
  parentName,
  { taskId, limit = 20, includeOutput = true } = {}
) {
  if (taskId) {
    const cleanId = String(taskId).trim();
    let row = db.get("SELECT * FROM delegations WHERE id = ?", cleanId);
    if (!row) {
      throw new Error(`Delegated task "${cleanId}" not found.`);
    }
    if (parentName && row.parent_name !== parentName) {
      throw new Error(`Delegated task "${cleanId}" belongs to "${row.parent_name}", not "${parentName}".`);
    }
    row = reconcileRunningRow(db, row);
    if (row.status !== "running" && !row.delivered_at) {
      const now = Date.now();
      db.run("UPDATE delegations SET delivered_at = ? WHERE id = ?", now, row.id);
      row = db.get("SELECT * FROM delegations WHERE id = ?", row.id);
    }
    return formatDelegationRow(row, { includeOutput });
  }

  const capped = Math.max(1, Math.min(Number(limit) || 20, 100));
  const rawRows = db.all(
    "SELECT * FROM delegations WHERE parent_name = ? ORDER BY started_at DESC LIMIT ?",
    parentName,
    capped
  );
  const rows = rawRows.map((r) => reconcileRunningRow(db, r));
  const counts = { running: 0, completed: 0, failed: 0, cancelled: 0 };
  for (const r of rows) {
    if (r.status in counts) counts[r.status]++;
  }
  const workState = counts.running > 0 ? "waiting_for_children" : "result_available";
  return {
    parent: parentName,
    count: rows.length,
    work_state: workState,
    counts,
    tasks: rows.map((r) => formatDelegationRow(r, { includeOutput: Boolean(includeOutput) })),
    next: counts.running > 0 ? DELEGATE_RUNNING_NEXT : DELEGATE_DONE_NEXT,
  };
}

export function cancelDelegation(db, parentName, taskId) {
  const cleanId = String(taskId ?? "").trim();
  if (!cleanId) throw new Error("task_id is required.");
  const row = db.get("SELECT * FROM delegations WHERE id = ?", cleanId);
  if (!row) throw new Error(`Delegated task "${cleanId}" not found.`);
  if (row.parent_name !== parentName) {
    throw new Error(`Delegated task "${cleanId}" belongs to "${row.parent_name}", not "${parentName}".`);
  }

  if (row.status !== "running") {
    return {
      ...formatDelegationRow(row, { includeOutput: false }),
      already_terminal: true,
      killed: false,
    };
  }

  let killed = false;
  if (row.pid && isPidAlive(row.pid)) {
    if (activeChildPids.has(row.pid)) {
      killed = killChildTree(row.pid, "SIGTERM");
      activeChildPids.delete(row.pid);
    } else {
      try {
        process.kill(row.pid, "SIGTERM");
        killed = true;
      } catch {
        // Process may have exited concurrently
      }
    }
  }

  const now = Date.now();
  db.run(
    "UPDATE delegations SET status = 'cancelled', completed_at = COALESCE(completed_at, ?) WHERE id = ?",
    now,
    cleanId
  );
  const updated = db.get("SELECT * FROM delegations WHERE id = ?", cleanId);
  return {
    ...formatDelegationRow(updated, { includeOutput: false }),
    already_terminal: false,
    killed,
  };
}
