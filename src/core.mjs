import { randomBytes } from "node:crypto";
import { basename } from "node:path";
import { emitOsc7501, mapAgentStateToOsc7501 } from "./osc7501.mjs";
import {
  detectTerminalTarget,
  findUniqueTerminalTargetForHarness,
  nudgeTerminalTarget,
  terminalKindLabel,
  WAKE_SUCCESS_REASONS,
} from "./wake.mjs";
import {
  cleanWorkstreamKey,
  computeWaitingStatus,
  detectGitContext,
  detectTmuxTarget,
  findTmuxPaneByPid,
  findUniqueTmuxPaneForHarness,
  inferRole,
  inferWorkstreamKey,
  projectOf,
  coordinatorRouteKey,
  OPS_PROJECT,
  requireWorkstreamKey,
  resolveWorkstreamKey,
  workstreamFamily,
  workstreamBare,
  workstreamEmoji,
  workstreamProject,
  worktreeRootOf,
} from "./workstream.mjs";

const MAX_HANDLE_LEN = 40;
const DEFAULT_READ_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_OFFLINE_AGENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const VALID_ROLES = new Set(["solo", "builder", "coordinator", "orchestrator"]);
const VALID_STATES = new Set(["working", "waiting_for_children", "idle", "stuck", "needs_input", "done"]);

export const PERMISSION_MODES = ["plan", "ask", "auto", "full"];
export const PERMISSION_RANK = Object.freeze({
  plan: 0,
  ask: 1,
  auto: 2,
  full: 3,
});
export const DELIVER_MODES = ["passive", "wake_idle", "interrupt"];

function normalizeBoundedKey(value, fieldName, maxLen = 128) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) {
    throw new Error(
      `Invalid ${fieldName}: length ${trimmed.length} exceeds maximum of ${maxLen} characters.`
    );
  }
  return trimmed;
}

export function normalizeIdempotencyKey(key) {
  return normalizeBoundedKey(key, "idempotency_key", 128);
}

export function normalizeRequestId(id) {
  return normalizeBoundedKey(id, "request_id", 128);
}

export function normalizePermissionMode(mode) {
  if (mode === undefined || mode === null || mode === "") return null;
  const s = String(mode).trim().toLowerCase();
  if (s === "default" || s === "none") return null;
  if (Object.hasOwn(PERMISSION_RANK, s)) return s;
  throw new Error(
    `Invalid permission_mode "${mode}". Expected one of: ${PERMISSION_MODES.join(", ")}.`
  );
}

/**
 * Return the more restrictive of two permission ceilings. A null side means
 * "nothing recorded", so the other side wins.
 */
export function lowerPermissionMode(a, b) {
  const x = normalizePermissionMode(a);
  const y = normalizePermissionMode(b);
  if (x === null) return y;
  if (y === null) return x;
  return PERMISSION_RANK[y] < PERMISSION_RANK[x] ? y : x;
}

function safeNormalizePermissionMode(mode) {
  try {
    return normalizePermissionMode(mode);
  } catch {
    return null;
  }
}

/**
 * Return the broader of two permission ceilings. A null side means "nothing
 * recorded", so the other side wins.
 */
export function raisePermissionMode(a, b) {
  const x = normalizePermissionMode(a);
  const y = normalizePermissionMode(b);
  if (x === null) return y;
  if (y === null) return x;
  return PERMISSION_RANK[y] > PERMISSION_RANK[x] ? y : x;
}

/**
 * A session has two modes: `permission_mode`, recorded when it was first seen
 * (fill-only), and `live_permission_mode`, the mode its harness reported most
 * recently. What the session may wake or delegate to is capped by the narrower
 * of the two; its protection against being woken uses the broader of the two.
 * So a mid-run switch can only narrow what a session reaches and only widen
 * what protects it. A null live mode leaves the recorded mode in charge.
 */
export function outgoingPermissionCeiling(recorded, live) {
  return lowerPermissionMode(recorded, live);
}

export function wakeProtectionMode(recorded, live) {
  return raisePermissionMode(recorded, live);
}

/**
 * Record a permission mode reported by the harness itself (for example the
 * `permission_mode` field Claude Code puts in hook payloads) on an existing
 * agents row, matched by name and checked by row id and pid.
 * - `permission_mode` (recorded) is fill-only: set when NULL, never changed.
 * - `live_permission_mode` is set to the reported mode every time it differs.
 * `mode` must already be canonical (plan/ask/auto/full); anything else changes nothing.
 */
export function recordHarnessPermissionMode(db, { name, pid, harness, mode }) {
  const next = safeNormalizePermissionMode(mode);
  if (!next || !name) return { updated: false, reason: "unknown_mode" };
  const hasValue = (v) => v !== null && v !== undefined;
  // Read-only fast path: most hook calls find nothing to change and need no write lock.
  // Find the row by name; if the session was renamed after the caller matched it,
  // fall back to its pid (the caller already verified it owns that pid).
  const findRow = () => {
    const cols = "id, pid, harness, permission_mode, live_permission_mode";
    const byName = db.get(`SELECT ${cols} FROM agents WHERE name = ?`, name);
    if (byName && (pid === undefined || byName.pid === pid)) return byName;
    if (pid !== undefined) {
      const byPid = harness
        ? db.all(`SELECT ${cols} FROM agents WHERE pid = ? AND harness = ?`, pid, harness)
        : db.all(`SELECT ${cols} FROM agents WHERE pid = ?`, pid);
      if (byPid.length === 1) return byPid[0];
    }
    return byName;
  };
  const peek = findRow();
  if (!peek) return { updated: false, reason: "no_row" };
  if (
    (pid === undefined || peek.pid === pid) &&
    (!harness || peek.harness === harness) &&
    hasValue(peek.permission_mode) &&
    peek.live_permission_mode === next
  ) {
    return {
      updated: false,
      permission_mode: safeNormalizePermissionMode(peek.permission_mode),
      live_permission_mode: next,
      reason: "unchanged",
    };
  }
  return db.transaction(() => {
    const row = findRow();
    if (!row) return { updated: false, reason: "no_row" };
    if (pid !== undefined && row.pid !== pid) return { updated: false, reason: "pid_mismatch" };
    if (harness && row.harness !== harness) return { updated: false, reason: "harness_mismatch" };
    const fillRecorded = !hasValue(row.permission_mode);
    if (!fillRecorded && row.live_permission_mode === next) {
      return {
        updated: false,
        permission_mode: safeNormalizePermissionMode(row.permission_mode),
        live_permission_mode: next,
        reason: "unchanged",
      };
    }
    if (fillRecorded) {
      db.run("UPDATE agents SET permission_mode = ? WHERE id = ? AND permission_mode IS NULL", next, row.id);
    }
    db.run("UPDATE agents SET live_permission_mode = ? WHERE id = ?", next, row.id);
    return {
      updated: true,
      permission_mode: fillRecorded ? next : safeNormalizePermissionMode(row.permission_mode),
      live_permission_mode: next,
    };
  });
}

/**
 * Enforce a monotonic permission ceiling: a narrower-privilege session may never
 * delegate to or nudge a strictly broader-privilege session/target.
 */
export function assertPermissionCeiling(callerMode, targetMode, action = "action") {
  const caller = normalizePermissionMode(callerMode);
  const target = normalizePermissionMode(targetMode);
  if (caller === null || target === null) return;
  if (PERMISSION_RANK[target] > PERMISSION_RANK[caller]) {
    throw new Error(
      `Permission escalation denied for ${action}: target permission_mode "${target}" exceeds caller ceiling "${caller}".`
    );
  }
}

/**
 * Auto-clear unread alert messages tied to one or more resolved request IDs so
 * coordinators/parents never wake up for a question the human already answered.
 */
export function resolveRequestMessages(db, requestIds, { resolvedAt = Date.now() } = {}) {
  const ids = (Array.isArray(requestIds) ? requestIds : [requestIds])
    .map((x) => (x === undefined || x === null ? "" : String(x).trim()))
    .filter(Boolean);
  if (ids.length === 0) return { resolved_count: 0 };

  let total = 0;
  for (const rid of ids) {
    const res = db.run(
      `UPDATE messages
       SET read_at = COALESCE(read_at, ?), resolved_at = COALESCE(resolved_at, ?)
       WHERE request_id = ? AND read_at IS NULL`,
      resolvedAt,
      resolvedAt,
      rid
    );
    total += res.changes;
  }
  return { resolved_count: total };
}

export function computeSendNextHint({ to, wakeStatus, recipientOnline, reply, deliverMode }) {
  if (reply) {
    if (reply.count > 0) {
      return "Reply received in thread. Process it and continue.";
    }
    return "No reply arrived before timeout. Do not poll in a tight loop; continue other work or end your turn and let hooks/watch wake you.";
  }
  if (to === "*") {
    return "Broadcast queued for online peers. Continue other work; replies arrive via inbox_check/hooks.";
  }
  if (WAKE_SUCCESS_REASONS.has(wakeStatus)) {
    return "Recipient was woken automatically. Do not poll inbox_check or inbox_wait in a loop; continue other work or end your turn.";
  }
  if (recipientOnline && wakeStatus === "blocked_on_prompt") {
    return "Recipient is waiting on a human prompt/approval dialog. Message is queued and will be picked up once unblocked.";
  }
  if (recipientOnline && wakeStatus === "user_typing") {
    return "User is currently typing in the recipient's pane. Message is queued and will be surfaced on its next hook/check.";
  }
  if (recipientOnline && (wakeStatus === "busy_or_active" || wakeStatus === "rate_limited")) {
    return "Recipient is active and will see this message on its next hook/check. Do not poll in a loop.";
  }
  if (recipientOnline && (wakeStatus === "pane_not_agent" || wakeStatus === "pane_dead" || wakeStatus === "terminal_not_found")) {
    return "Recipient's terminal does not appear to be running the agent foreground session. Message is queued for its next hook/inbox_check.";
  }
  if (recipientOnline && wakeStatus === "vscode_no_ext") {
    return `Recipient is in a VS Code terminal, but the x-harness wake extension did not respond (run \`x-harness init\` and reload VS Code, or ask it to run \`x-harness watch --name ${to}\`). Message is queued for its next hook/inbox_check.`;
  }
  if (recipientOnline && (wakeStatus === "no_tmux" || wakeStatus === "no_terminal")) {
    return `Recipient is online without an auto-wake terminal (tmux/iTerm2/Ghostty/Terminal/VS Code). Message is queued for its next hook/inbox_check, or ask it to run \`x-harness watch --name ${to}\`.`;
  }
  if (deliverMode === "passive") {
    return "Message queued passively (auto-wake disabled). Recipient will see it on next inbox_check or hook.";
  }
  if (!recipientOnline) {
    return "Message queued for offline/unregistered recipient. It will be delivered on next SessionStart or inbox_check.";
  }
  return "Message queued. Continue other work or end your turn; avoid tight polling loops.";
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function sanitizeSegment(input, maxLen = MAX_HANDLE_LEN) {
  return String(input ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxLen)
    .replace(/-+$/, "");
}

export function detectGitBranch(cwd) {
  return detectGitContext(cwd).branch;
}

export function cleanBranchOrDirSlug(branch, cwd) {
  const raw =
    branch && branch !== "HEAD" && branch !== "main" && branch !== "master"
      ? branch
      : basename(cwd) || branch || "session";
  const stripped = raw
    .replace(/^(origin\/)?(users?\/[^/]+\/)?/i, "")
    .replace(/^(feature|feat|fix|bugfix|hotfix|chore|refactor|wip|claude|codex|agy)\//i, "");
  return sanitizeSegment(stripped, 28) || "session";
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

export function createInboxSession(db, opts = {}) {
  const harness =
    opts.harness || process.env.X_HARNESS_HARNESS || process.env.AGENT_INBOX_HARNESS || "unknown";
  const cwd = opts.cwd || process.cwd();
  const pid = opts.pid ?? process.pid;
  const sessionId = opts.sessionId || randomBytes(6).toString("hex");
  const gitCtx = opts.branch !== undefined ? { branch: opts.branch, gitCommonDir: null } : detectGitContext(cwd);
  const branch = gitCtx.branch;
  const worktreeRoot = opts.worktreeRoot ?? worktreeRootOf(cwd, gitCtx.gitCommonDir);
  const project =
    opts.project !== undefined
      ? opts.project
      : projectOf(cwd, gitCtx.gitCommonDir) ?? (opts.worktreeRoot ? projectOf(opts.worktreeRoot) : null);
  const resolveCodexTmuxTarget = (targetHarness, targetCwd, excludeName = null, targetPid = null) => {
    const claimIfUnheld = (candidate) => {
      if (!candidate) return null;
      const holder = db
        .all("SELECT name, pid FROM agents WHERE tmux_target = ?", candidate)
        .find((r) => isPidAlive(r.pid) && r.name !== excludeName);
      return holder ? null : candidate;
    };
    if (targetPid && targetHarness) {
      const byPid = claimIfUnheld(findTmuxPaneByPid({ harness: targetHarness, pid: targetPid }));
      if (byPid) return byPid;
    }
    if (String(targetHarness || "").toLowerCase() !== "codex" || !targetCwd) return null;
    // Only match by cwd when unambiguous: at most one other online codex agent in this cwd
    const peers = db
      .all("SELECT name, pid, tmux_target FROM agents WHERE harness = 'codex' AND cwd = ?", targetCwd)
      .filter((r) => isPidAlive(r.pid) && r.name !== excludeName);
    if (peers.length > 0) return null;
    return claimIfUnheld(findUniqueTmuxPaneForHarness({ harness: "codex", cwd: targetCwd }));
  };
  const resolveCodexTerminalTarget = (targetHarness, targetCwd, excludeName = null) => {
    if (String(targetHarness || "").toLowerCase() !== "codex" || !targetCwd) return null;
    const peers = db
      .all("SELECT name, pid, terminal_target FROM agents WHERE harness = 'codex' AND cwd = ?", targetCwd)
      .filter((r) => isPidAlive(r.pid) && r.name !== excludeName);
    if (peers.length > 0) return null;
    const candidate = findUniqueTerminalTargetForHarness({ harness: "codex", cwd: targetCwd });
    if (!candidate) return null;
    const holder = db
      .all("SELECT name, pid FROM agents WHERE terminal_target = ?", candidate)
      .find((r) => isPidAlive(r.pid) && r.name !== excludeName);
    return holder ? null : candidate;
  };
  const tmuxTarget =
    opts.tmuxTarget !== undefined
      ? opts.tmuxTarget
      : detectTmuxTarget() || resolveCodexTmuxTarget(harness, cwd, null, pid);
  const terminalTarget =
    opts.terminalTarget !== undefined
      ? opts.terminalTarget
      : tmuxTarget
        ? null
        : detectTerminalTarget({ cwd, pid }) || resolveCodexTerminalTarget(harness, cwd);

  const harnessSlug = sanitizeSegment(harness, 10) || "agent";
  const defaultSlug = cleanBranchOrDirSlug(branch, cwd);
  const isDelegatedChild = Boolean(process.env.X_HARNESS_DELEGATE_TASK_ID);
  const envName =
    opts.name !== undefined
      ? sanitizeSegment(opts.name, opts.oneShot ? MAX_HANDLE_LEN : MAX_HANDLE_LEN - 4)
      : !isDelegatedChild && process.env.X_HARNESS_NAME
        ? sanitizeSegment(process.env.X_HARNESS_NAME, MAX_HANDLE_LEN - 4)
        : "";
  if (opts.oneShot && opts.name !== undefined && (!envName || envName === "*")) {
    throw new Error("Invalid agent name. Use letters, digits, '.', '_', or '-' (not '*').");
  }
  // Reserve 4 chars so collision suffixes like `-2`, `-99` are never truncated off
  const baseDefault =
    envName || sanitizeSegment(`${harnessSlug}-${defaultSlug}`, MAX_HANDLE_LEN - 4) || "session";

  let myName = baseDefault;
  let mySummary = null;
  const envRole = process.env.X_HARNESS_ROLE ? String(process.env.X_HARNESS_ROLE).trim().toLowerCase() : null;
  let myRole =
    opts.role && VALID_ROLES.has(opts.role)
      ? opts.role
      : envRole && VALID_ROLES.has(envRole)
        ? envRole
        : inferRole(cwd);
  // A delegated child must never inherit coordinator/orchestrator role and hijack workstream ownership
  if (isDelegatedChild && (myRole === "coordinator" || myRole === "orchestrator")) {
    myRole = "builder";
  }
  const isCoordinatorRole = (role) => role === "coordinator" || role === "orchestrator";
  const explicitRole = Boolean(opts.role && VALID_ROLES.has(opts.role));
  // A builder whose project key reports to an `_ops/<ws>` coordinator joins `_ops/<ws>`, so its
  // board items, PRs and triage rows land where that coordinator reads. Coordinators keep theirs.
  const attachWs = (key, role = myRole) =>
    key && !isCoordinatorRole(role) ? coordinatorRouteKey(db, key) : key;
  // A coordinator in a project lane naming a bare workstream must not take over the `_ops/<ws>`
  // board that bare name now means. Sessions whose project is unknown are not judged.
  const claimsOpsFromProject = (role, input, key) =>
    isCoordinatorRole(role) &&
    workstreamProject(key) === OPS_PROJECT &&
    Boolean(project) &&
    project !== OPS_PROJECT &&
    !String(input).includes("/");
  const inferredWs = () => {
    const key = inferWorkstreamKey(cwd, gitCtx.gitCommonDir);
    try {
      return key ? attachWs(resolveWorkstreamKey(db, key, { project })) : null;
    } catch {
      return null; // a bare folder name two projects share: register none rather than a third board
    }
  };
  // A bare name (`frag`) resolves to its one `<project>/frag` key. At startup an ambiguous
  // name must not kill the server, nor create a third bare row: use the folder's key, else none.
  const startupWs = (input) => {
    try {
      const key = resolveWorkstreamKey(db, input, { project });
      if (claimsOpsFromProject(myRole, input, key)) return inferredWs(); // keep the folder's key
      return attachWs(key);
    } catch (err) {
      const fallback = inferredWs();
      try {
        process.stderr.write(
          `x-harness: ${err?.message || err} Using ${fallback ? `"${fallback}"` : "no workstream"}.\n`
        );
      } catch {
        // stderr closed
      }
      return fallback;
    }
  };
  const envWs = process.env.X_HARNESS_WORKSTREAM
    ? cleanWorkstreamKey(process.env.X_HARNESS_WORKSTREAM)
    : null;
  let myWorkstream =
    opts.workstream !== undefined
      ? opts.workstream
        ? startupWs(opts.workstream)
        : null
      : envWs
        ? startupWs(envWs)
        : inferredWs();
  // A one-shot `x-harness call` never claims coordinator or orchestrator from the folder or
  // the env; only an explicit (valid) role does. Demoted after the workstream is worked out,
  // so the call keeps the board the folder's role would have used.
  let demotedRole = null;
  if (opts.oneShot && !explicitRole && isCoordinatorRole(myRole)) {
    demotedRole = myRole;
    myRole = "solo";
  }
  let myState = "idle";
  let myStateNote = null;
  let myPrUrl = null;
  let myPermissionMode = normalizePermissionMode(
    opts.permissionMode !== undefined ? opts.permissionMode : process.env.X_HARNESS_PERMISSION_MODE
  );
  // The mode the harness reported most recently (hook-written). Kept apart from
  // myPermissionMode, which is the recorded ceiling and is written back by registerSelf.
  let myLivePermissionMode = null;
  // A one-shot call's --permission-mode is checked once against the env ceiling (or "ask"),
  // and nothing later widens it. Clearing a ceiling is refused.
  if (opts.oneShotPermissionMode !== undefined) {
    const requested = normalizePermissionMode(opts.oneShotPermissionMode);
    if (requested === null && myPermissionMode !== null) {
      throw new Error(
        `Permission escalation denied for x-harness call: cannot clear permission_mode ceiling "${myPermissionMode}".`
      );
    }
    if (requested !== null) {
      assertPermissionCeiling(myPermissionMode ?? "ask", requested, "x-harness call");
      myPermissionMode = requested;
    }
  }
  const sessionStartedAt = Date.now();

  // Another process (the harness hook) can lower the recorded ceiling on this session's
  // row and sets its live mode. Adopt the recorded one only downward; take live as is.
  // Returns the outgoing ceiling: the narrower of recorded and live.
  // `strict` (used before wake/delegation ceiling checks) fails closed when the row cannot be read.
  function syncPermissionFromDb({ strict = false, ownRow } = {}) {
    try {
      const row =
        ownRow !== undefined
          ? ownRow
          : db.get("SELECT permission_mode, live_permission_mode FROM agents WHERE id = ?", sessionId);
      myPermissionMode = lowerPermissionMode(
        myPermissionMode,
        safeNormalizePermissionMode(row?.permission_mode)
      );
      myLivePermissionMode = safeNormalizePermissionMode(row?.live_permission_mode);
    } catch (err) {
      if (strict) {
        throw new Error(
          `Permission check failed: could not read this session's permission_mode (${err?.message || err}).`
        );
      }
    }
    return outgoingPermissionCeiling(myPermissionMode, myLivePermissionMode);
  }

  function upsertWorkstreamOwner(wsName, ownerName) {
    if (!wsName) return;
    const now = Date.now();
    // Owning `_ops/<ws>` claims project builders even after this session row is pruned, so a
    // coordinator that registers elsewhere stops owning its other `_ops` boards.
    db.run(
      "UPDATE workstreams SET owner_agent = NULL, updated_at = ? WHERE owner_agent = ? AND name LIKE ? AND name != ?",
      now,
      ownerName,
      `${OPS_PROJECT}/%`,
      wsName
    );
    const existing = db.get("SELECT * FROM workstreams WHERE name = ?", wsName);
    if (existing) {
      db.run("UPDATE workstreams SET owner_agent = ?, updated_at = ? WHERE name = ?", ownerName, now, wsName);
    } else {
      db.run(
        `INSERT INTO workstreams (name, repo_root, pattern, emoji, owner_agent, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
        wsName,
        worktreeRoot,
        `${workstreamBare(wsName)}-*`,
        workstreamEmoji(wsName),
        ownerName,
        now
      );
    }
  }

  // After `migrate-keys` renamed this session's row (`frag` -> `dupe-com/frag`), keep the new
  // key instead of writing the old bare name back.
  function keptWorkstream() {
    if (!myWorkstream || myWorkstream.includes("/")) return myWorkstream;
    try {
      const rowWs = db.get("SELECT workstream FROM agents WHERE id = ?", sessionId)?.workstream;
      if (rowWs && rowWs.includes("/") && workstreamBare(rowWs) === myWorkstream) myWorkstream = rowWs;
    } catch {
      // keep the in-memory value
    }
    return myWorkstream;
  }

  function registerSelf(name, summary, meta = {}) {
    const clean = sanitizeSegment(name, MAX_HANDLE_LEN);
    if (!clean || clean === "*") {
      throw new Error("Invalid agent name. Use letters, digits, '.', '_', or '-' (not '*').");
    }
    let nextRole =
      meta.role !== undefined ? (VALID_ROLES.has(meta.role) ? meta.role : myRole) : myRole;
    if (process.env.X_HARNESS_DELEGATE_TASK_ID && (nextRole === "coordinator" || nextRole === "orchestrator")) {
      nextRole = "builder";
    }
    let nextWorkstream;
    if (meta.workstream === undefined) {
      nextWorkstream = keptWorkstream();
      // A builder that joined `_ops/<ws>` from a project lane cannot turn into its coordinator implicitly.
      // A one-shot call that gives a valid role argument is checked against its role before demotion.
      const roleBefore = demotedRole && meta.role !== undefined && VALID_ROLES.has(meta.role) ? demotedRole : myRole;
      if (
        nextRole === "coordinator" &&
        roleBefore !== "coordinator" &&
        workstreamProject(nextWorkstream) === OPS_PROJECT &&
        project &&
        project !== OPS_PROJECT
      ) {
        throw new Error(
          `This session joined ${nextWorkstream} as a builder from project ${project}. To coordinate it, pass workstream: "${nextWorkstream}" explicitly.`
        );
      }
    } else {
      const key = meta.workstream ? resolveWorkstreamKey(db, meta.workstream, { project }) : null;
      if (key && claimsOpsFromProject(nextRole, meta.workstream, key)) {
        throw new Error(
          `"${meta.workstream}" is the ${key} coordinator's workstream. A coordinator in project ${project} must use the full <project>/<ws> name.`
        );
      }
      nextWorkstream = key ? attachWs(key, nextRole) : null;
    }
    const nextPrUrl = meta.prUrl !== undefined ? (meta.prUrl ? String(meta.prUrl).trim() : null) : myPrUrl;
    const nextState =
      meta.state !== undefined && VALID_STATES.has(meta.state) ? meta.state : myState;
    const nextStateNote = meta.stateNote !== undefined ? meta.stateNote : myStateNote;
    // Validate an explicit permission_mode against a given ceiling; runs again inside the
    // transaction against the freshly read row so a concurrent hook write cannot be skipped.
    const requestedPermissionMode =
      meta.permissionMode !== undefined ? normalizePermissionMode(meta.permissionMode) : undefined;
    const resolvePermission = (ceiling) => {
      if (requestedPermissionMode === undefined) return ceiling;
      if (ceiling !== null) {
        if (requestedPermissionMode === null) {
          throw new Error(
            `Permission escalation denied for inbox_register: cannot clear permission_mode ceiling "${ceiling}".`
          );
        }
        assertPermissionCeiling(ceiling, requestedPermissionMode, "inbox_register");
      } else if (requestedPermissionMode !== null) {
        assertPermissionCeiling("ask", requestedPermissionMode, "inbox_register");
      }
      return requestedPermissionMode;
    };
    syncPermissionFromDb();
    let nextPermissionMode = resolvePermission(myPermissionMode);
    let nextLivePermissionMode = myLivePermissionMode;

    const now = Date.now();
    const prevName = myName;

    db.transaction(() => {
      // Re-read under the write lock: a migration may have renamed this row since.
      if (meta.workstream === undefined) nextWorkstream = keptWorkstream();
      const existing = db.get("SELECT id, pid, name FROM agents WHERE name = ?", clean);
      if (existing && existing.id !== sessionId) {
        if (isPidAlive(existing.pid)) {
          throw new Error(
            `Handle "${clean}" is already held by an active session (pid ${existing.pid}). Pick another name.`
          );
        }
        db.run("DELETE FROM agents WHERE id = ?", existing.id);
      }

      const ownRow = db.get(
        "SELECT permission_mode, live_permission_mode, attention, attention_at, tmux_target, terminal_target FROM agents WHERE id = ?",
        sessionId
      );
      nextPermissionMode = resolvePermission(
        lowerPermissionMode(myPermissionMode, safeNormalizePermissionMode(ownRow?.permission_mode))
      );
      // Re-registering rewrites the row; keep the live mode and hook-backfilled targets.
      nextLivePermissionMode = ownRow ? ownRow.live_permission_mode ?? null : myLivePermissionMode;
      const effectiveTmuxTarget = tmuxTarget || ownRow?.tmux_target || null;
      const effectiveTerminalTarget = terminalTarget || ownRow?.terminal_target || null;
      db.run("DELETE FROM agents WHERE id = ?", sessionId);
      db.run(
        `INSERT INTO agents (
           id, name, harness, cwd, branch, pid, summary,
           role, workstream, worktree_root, state, state_note, pr_url, tmux_target, terminal_target,
           permission_mode, live_permission_mode, attention, attention_at, registered_at, last_seen_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionId,
        clean,
        harness,
        cwd,
        branch,
        pid,
        summary !== undefined ? summary : mySummary,
        nextRole,
        nextWorkstream,
        worktreeRoot,
        nextState,
        nextStateNote,
        nextPrUrl,
        effectiveTmuxTarget,
        effectiveTerminalTarget,
        nextPermissionMode,
        nextLivePermissionMode,
        // Hook-observed attention (blocked/done/...) survives a re-register.
        ownRow?.attention ?? null,
        ownRow?.attention_at ?? null,
        sessionStartedAt,
        now
      );

      if (nextRole === "coordinator" && nextWorkstream) {
        upsertWorkstreamOwner(nextWorkstream, clean);
      }
    });

    myName = clean;
    if (summary !== undefined) mySummary = summary;
    myRole = nextRole;
    myWorkstream = nextWorkstream;
    myPrUrl = nextPrUrl;
    myState = nextState;
    myStateNote = nextStateNote;
    myPermissionMode = nextPermissionMode;
    myLivePermissionMode = safeNormalizePermissionMode(nextLivePermissionMode);
    return { name: myName, previous_name: prevName };
  }

  function registerAutoDefault() {
    for (let i = 1; i <= 99; i++) {
      const candidate = i === 1 ? baseDefault : `${baseDefault}-${i}`;
      try {
        registerSelf(candidate, null);
        return;
      } catch {
        // Collision with an active peer — try next numeric suffix
      }
    }
    const fallback = `${baseDefault.slice(0, MAX_HANDLE_LEN - 5)}-${sessionId.slice(0, 4)}`;
    registerSelf(fallback, null);
  }

  function pruneStale() {
    const now = Date.now();
    const readCutoff = now - DEFAULT_READ_TTL_MS;
    const agentCutoff = now - DEFAULT_OFFLINE_AGENT_TTL_MS;

    db.run("DELETE FROM messages WHERE read_at IS NOT NULL AND read_at < ?", readCutoff);
    db.run("DELETE FROM broadcast_reads WHERE message_id NOT IN (SELECT id FROM messages)");

    const staleAgents = db.all("SELECT id, pid FROM agents WHERE last_seen_at < ?", agentCutoff);
    for (const a of staleAgents) {
      if (!isPidAlive(a.pid)) {
        db.run("DELETE FROM agents WHERE id = ?", a.id);
      }
    }
  }

  function touchSelf() {
    db.run("UPDATE agents SET last_seen_at = ? WHERE id = ?", Date.now(), sessionId);
  }

  function countUnread(agentName = myName) {
    const direct =
      db.get("SELECT COUNT(*) AS c FROM messages WHERE to_name = ? AND read_at IS NULL", agentName)
        ?.c ?? 0;

    const broadcasts =
      db.get(
        `SELECT COUNT(*) AS c FROM messages m
         WHERE m.to_name = '*'
           AND m.from_name != ?
           AND m.created_at >= COALESCE((SELECT registered_at FROM agents WHERE name = ?), 0)
           AND NOT EXISTS (
             SELECT 1 FROM broadcast_reads br
             WHERE br.message_id = m.id AND br.agent_name = ?
           )`,
        agentName,
        agentName,
        agentName
      )?.c ?? 0;

    return Number(direct) + Number(broadcasts);
  }

  function fetchMessages({
    forName = myName,
    includeRead = false,
    unsurfacedOnly = false,
    threadId,
    from,
    limit = 50,
    markRead = true,
    markSurfaced = false,
  } = {}) {
    const capped = Math.max(1, Math.min(Number(limit) || 50, 200));
    const clauses = [`(m.to_name = ? OR (m.to_name = '*' AND m.from_name != ?))`];
    const params = [forName, forName];

    if (!includeRead) {
      clauses.push(
        `((m.to_name = ? AND m.read_at IS NULL${unsurfacedOnly ? " AND m.surfaced_at IS NULL" : ""}) OR (m.to_name = '*' AND m.created_at >= COALESCE((SELECT registered_at FROM agents WHERE name = ?), 0) AND NOT EXISTS (
            SELECT 1 FROM broadcast_reads br WHERE br.message_id = m.id AND br.agent_name = ?
         )))`
      );
      params.push(forName, forName, forName);
    }
    if (threadId) {
      clauses.push("m.thread_id = ?");
      params.push(threadId);
    }
    if (from) {
      clauses.push("m.from_name = ?");
      params.push(from);
    }
    params.push(capped);

    const rows = db.all(
      `SELECT m.id, m.thread_id, m.from_name, m.from_harness, m.to_name,
              m.subject, m.body, m.priority, m.deliver_mode, m.idempotency_key,
              m.request_id, m.created_at, m.read_at, m.surfaced_at, m.resolved_at
       FROM messages m
       WHERE ${clauses.join(" AND ")}
       ORDER BY m.id ASC
       LIMIT ?`,
      ...params
    );

    if ((markRead || markSurfaced) && rows.length > 0) {
      const now = Date.now();
      db.transaction(() => {
        for (const r of rows) {
          if (markRead) {
            if (r.to_name === "*") {
              db.run(
                "INSERT OR IGNORE INTO broadcast_reads (message_id, agent_name, read_at) VALUES (?, ?, ?)",
                r.id,
                forName,
                now
              );
            } else {
              db.run("UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL", now, r.id);
            }
          }
          if (markSurfaced && r.to_name !== "*") {
            db.run("UPDATE messages SET surfaced_at = ? WHERE id = ? AND surfaced_at IS NULL", now, r.id);
          }
        }
      });
    }

    return rows.map((m) => ({
      ...m,
      created_iso: new Date(m.created_at).toISOString(),
    }));
  }

  async function waitForMessages({
    forName = myName,
    timeoutSeconds = 30,
    threadId,
    from,
    markRead = true,
    pollMs = 200,
  } = {}) {
    const cappedSec = Math.max(1, Math.min(Number(timeoutSeconds) || 30, 110));
    const deadline = Date.now() + cappedSec * 1000;

    try {
      db.run("UPDATE agents SET watcher_pid = ? WHERE name = ?", process.pid, forName);
    } catch {
      // Best-effort
    }

    try {
      while (true) {
        const msgs = fetchMessages({ forName, includeRead: false, threadId, from, markRead });
        if (msgs.length > 0) {
          return { self: forName, timed_out: false, count: msgs.length, messages: msgs };
        }
        if (Date.now() >= deadline) {
          return { self: forName, timed_out: true, count: 0, messages: [] };
        }
        await sleep(pollMs);
      }
    } finally {
      try {
        db.run(
          "UPDATE agents SET watcher_pid = NULL WHERE name = ? AND watcher_pid = ?",
          forName,
          process.pid
        );
      } catch {
        // Best-effort
      }
    }
  }

  async function sendMessage({
    to,
    body,
    subject,
    threadId,
    priority = "normal",
    waitForReplySeconds,
    wake = true,
    deliverMode,
    idempotencyKey,
    requestId,
  }) {
    const cleanTo = to === "*" ? "*" : sanitizeSegment(to, MAX_HANDLE_LEN);
    if (!cleanTo) throw new Error("Recipient 'to' is required (agent handle or '*').");
    if (!body || !String(body).trim()) throw new Error("Message 'body' cannot be empty.");

    const cleanPriority = ["low", "normal", "urgent"].includes(priority) ? priority : "normal";
    const cleanDeliverMode =
      deliverMode !== undefined && deliverMode !== null && deliverMode !== ""
        ? String(deliverMode).trim().toLowerCase()
        : wake === false
          ? "passive"
          : "wake_idle";
    if (!DELIVER_MODES.includes(cleanDeliverMode)) {
      throw new Error(
        `Invalid deliver_mode "${deliverMode}". Expected one of: ${DELIVER_MODES.join(", ")}.`
      );
    }

    const cleanIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);
    const cleanRequestId = normalizeRequestId(requestId);

    if (cleanIdempotencyKey) {
      const existing = db.get(
        `SELECT id, thread_id, from_name, to_name, priority, deliver_mode, request_id
         FROM messages
         WHERE from_name = ? AND idempotency_key = ?
         LIMIT 1`,
        myName,
        cleanIdempotencyKey
      );
      if (existing) {
        return {
          message_id: existing.id,
          thread_id: existing.thread_id,
          from: existing.from_name,
          to: existing.to_name,
          priority: existing.priority,
          deliver_mode: existing.deliver_mode || cleanDeliverMode,
          ...(existing.request_id ? { request_id: existing.request_id } : {}),
          deduplicated: true,
          recipient_status: "deduplicated",
          wake: "none",
          next: "Duplicate send suppressed via idempotency_key. Do not retry; continue other work.",
        };
      }
    }

    const recipientRow =
      cleanTo === "*"
        ? null
        : db.get(
            "SELECT id, name, harness, cwd, pid, tmux_target, terminal_target, watcher_pid, last_nudged_at, permission_mode, live_permission_mode, attention, attention_at FROM agents WHERE name = ?",
            cleanTo
          );

    if (cleanDeliverMode !== "passive" && recipientRow) {
      // Read both sides' modes in one statement so the check compares one snapshot.
      // Match the recipient by row id, so the check is on the session whose pane gets woken.
      let pair = [];
      try {
        pair = db.all(
          "SELECT id, permission_mode, live_permission_mode FROM agents WHERE id IN (?, ?)",
          sessionId,
          recipientRow.id
        );
      } catch (err) {
        throw new Error(
          `Permission check failed: could not read this session's permission_mode (${err?.message || err}).`
        );
      }
      const ownRow = pair.find((r) => r.id === sessionId) ?? null;
      const target = pair.find((r) => r.id === recipientRow.id) ?? recipientRow;
      const outgoing = syncPermissionFromDb({ strict: true, ownRow });
      if (outgoing) {
        // The recipient is protected by the broader of its recorded and live modes.
        // An invalid stored value throws here rather than lowering the protection.
        assertPermissionCeiling(
          outgoing,
          wakeProtectionMode(target.permission_mode, target.live_permission_mode),
          `waking "${cleanTo}" (${cleanDeliverMode})`
        );
      }
    }

    const now = Date.now();
    const resolvedThreadId = threadId?.trim() || `thread-${randomBytes(4).toString("hex")}`;

    const info = db.run(
      `INSERT INTO messages (
         thread_id, from_name, from_harness, to_name, subject, body, priority,
         deliver_mode, idempotency_key, request_id, created_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      resolvedThreadId,
      myName,
      harness,
      cleanTo,
      subject ?? null,
      String(body),
      cleanPriority,
      cleanDeliverMode,
      cleanIdempotencyKey,
      cleanRequestId,
      now
    );

    const recipientOnline = Boolean(recipientRow && isPidAlive(recipientRow.pid));
    let recipientTmuxTarget = recipientRow?.tmux_target || null;
    let recipientTerminalTarget = recipientRow?.terminal_target || null;
    if (
      cleanTo !== "*" &&
      recipientOnline &&
      !recipientTmuxTarget &&
      !recipientTerminalTarget &&
      cleanDeliverMode !== "passive" &&
      process.env.X_HARNESS_NO_AUTO_WAKE !== "1"
    ) {
      const discovered = resolveCodexTmuxTarget(recipientRow.harness, recipientRow.cwd, recipientRow.name, recipientRow.pid);
      if (discovered) {
        recipientTmuxTarget = discovered;
        try {
          db.run(
            "UPDATE agents SET tmux_target = ? WHERE name = ? AND tmux_target IS NULL",
            discovered,
            cleanTo
          );
        } catch {
          // Best-effort backfill
        }
      } else {
        const discoveredTerm = resolveCodexTerminalTarget(recipientRow.harness, recipientRow.cwd, recipientRow.name);
        if (discoveredTerm) {
          recipientTerminalTarget = discoveredTerm;
          try {
            db.run(
              "UPDATE agents SET terminal_target = ? WHERE name = ? AND terminal_target IS NULL",
              discoveredTerm,
              cleanTo
            );
          } catch {
            // Best-effort backfill
          }
        }
      }
    }
    let wakeStatus = "none";
    if (cleanTo !== "*" && recipientOnline) {
      if (recipientRow.watcher_pid && isPidAlive(recipientRow.watcher_pid)) {
        wakeStatus = "watcher";
      } else if (cleanDeliverMode === "passive" || process.env.X_HARNESS_NO_AUTO_WAKE === "1") {
        wakeStatus = "disabled";
      } else if (!recipientTmuxTarget && !recipientTerminalTarget) {
        wakeStatus = "no_tmux";
      } else if (
        (tmuxTarget && recipientTmuxTarget && recipientTmuxTarget === tmuxTarget) ||
        (terminalTarget && recipientTerminalTarget && recipientTerminalTarget === terminalTarget)
      ) {
        wakeStatus = "same_pane";
      } else if (
        recipientRow.last_nudged_at &&
        now - recipientRow.last_nudged_at < 5000
      ) {
        wakeStatus = "rate_limited";
      } else {
        const nudge = nudgeTerminalTarget({
          tmuxTarget: recipientTmuxTarget,
          terminalTarget: recipientTerminalTarget,
          nudgeText: "Check x-harness inbox",
          allowInterrupt: cleanDeliverMode === "interrupt",
          attention: recipientRow.attention ?? null,
          attentionAt: recipientRow.attention_at ?? null,
          harness: recipientRow.harness ?? null,
          pid: recipientRow.pid ?? null,
          now,
        });
        wakeStatus = nudge.reason;
        if (nudge.nudged) {
          db.run("UPDATE agents SET last_nudged_at = ? WHERE name = ?", now, cleanTo);
        }
      }
    }

    const result = {
      message_id: info.lastInsertRowid,
      thread_id: resolvedThreadId,
      from: myName,
      to: cleanTo,
      priority: cleanPriority,
      deliver_mode: cleanDeliverMode,
      ...(cleanRequestId ? { request_id: cleanRequestId } : {}),
      ...(cleanIdempotencyKey ? { idempotency_key: cleanIdempotencyKey } : {}),
      deduplicated: false,
      recipient_status:
        cleanTo === "*"
          ? "broadcast"
          : recipientRow
            ? recipientOnline
              ? `online (${recipientRow.harness})`
              : `offline (${recipientRow.harness}, queued)`
            : "not_registered_yet (queued)",
      wake: wakeStatus,
    };

    if (waitForReplySeconds && Number(waitForReplySeconds) > 0) {
      const reply = await waitForMessages({
        timeoutSeconds: Number(waitForReplySeconds),
        threadId: resolvedThreadId,
      });
      result.reply = reply;
    }

    result.next = computeSendNextHint({
      to: cleanTo,
      wakeStatus,
      recipientOnline,
      reply: result.reply,
      deliverMode: cleanDeliverMode,
    });

    return result;
  }

  async function reportStatus({ state, note, prUrl, workstream, requestId } = {}) {
    if (!VALID_STATES.has(state)) {
      throw new Error(`Invalid state "${state}". Expected one of: ${[...VALID_STATES].join(", ")}.`);
    }
    const cleanNote = note !== undefined && note !== null ? String(note).trim() : null;
    const cleanPr = prUrl !== undefined && prUrl !== null ? String(prUrl).trim() : myPrUrl;
    const dbRow = db.get("SELECT workstream FROM agents WHERE id = ?", sessionId);
    const registeredWs = dbRow ? dbRow.workstream || null : myWorkstream;
    const requestedWs =
      workstream !== undefined && workstream !== null && String(workstream).trim()
        ? cleanWorkstreamKey(workstream)
        : null;
    // A bare name matches the registered key's workstream part (`frag` ~ `dupe-com/frag`).
    let sameWs =
      requestedWs === registeredWs ||
      (requestedWs && !requestedWs.includes("/") && registeredWs && workstreamBare(registeredWs) === requestedWs);
    if (requestedWs && !sameWs) {
      // e.g. `dupe-com/frag` on an unmigrated database, where the session joined bare `frag`.
      try {
        const requestedKey = resolveWorkstreamKey(db, requestedWs, { project });
        sameWs = requestedKey === registeredWs || coordinatorRouteKey(db, requestedKey) === registeredWs;
      } catch {
        sameWs = false;
      }
    }
    if (requestedWs && !sameWs) {
      throw new Error(
        `Cannot change workstream via inbox_report (registered: "${registeredWs || "none"}", requested: "${requestedWs}"). Use inbox_register to change workstream.`
      );
    }
    let ws = registeredWs;
    const cleanRequestId = normalizeRequestId(requestId);
    const now = Date.now();

    let resolvedAlerts = 0;
    db.transaction(() => {
      // Re-read under the write lock, so a migration that just renamed the row is followed.
      const lockedRow = db.get("SELECT workstream FROM agents WHERE id = ?", sessionId);
      if (lockedRow && lockedRow.workstream && ws && workstreamBare(lockedRow.workstream) === workstreamBare(ws)) {
        ws = lockedRow.workstream;
      }
      db.run(
        `UPDATE agents
         SET state = ?, state_note = ?, pr_url = ?, last_seen_at = ?
         WHERE id = ?`,
        state,
        cleanNote,
        cleanPr,
        now,
        sessionId
      );
      // A builder whose coordinator lives in ~/Work/_ops reports to that coordinator's board.
      if (ws) ws = coordinatorRouteKey(db, ws);
      if (ws) {
        const line = [state, cleanPr, cleanNote].filter(Boolean).join(" — ");
        db.run(
          `INSERT INTO board_events (workstream, actor, kind, body, created_at)
           VALUES (?, ?, 'report', ?, ?)`,
          ws,
          myName,
          line,
          now
        );
      }
      // Auto-clear stale unread blocker/input alerts when the builder actively resumes or finishes.
      if (state === "working" || state === "waiting_for_children" || state === "done") {
        const toResolve = [
          `report:${myName}:needs_input`,
          `report:${myName}:stuck`,
          ...(cleanRequestId ? [cleanRequestId] : []),
        ];
        resolvedAlerts = resolveRequestMessages(db, toResolve, { resolvedAt: now }).resolved_count;
      }
    });

    myState = state;
    myStateNote = cleanNote;
    myPrUrl = cleanPr;

    const oscMapped = mapAgentStateToOsc7501(state);
    emitOsc7501({
      ...oscMapped,
      app: harness || "x-harness",
      title: myName,
      msg: cleanNote || undefined,
    });

    // Notify live coordinator for this session's registered workstream (if any and not self)
    let notified = null;
    if (ws) {
      const coord = db.get(
        `SELECT name, pid FROM agents
         WHERE role = 'coordinator' AND workstream = ? AND name != ?
         ORDER BY last_seen_at DESC LIMIT 1`,
        ws,
        myName
      );
      if (coord && isPidAlive(coord.pid)) {
        const body = `[report] ${myName}: ${state}${cleanPr ? ` ${cleanPr}` : ""}${cleanNote ? ` — ${cleanNote}` : ""}`;
        const isBlocker = state === "stuck" || state === "needs_input";
        const priority = isBlocker ? "urgent" : "normal";
        const alertRequestId = cleanRequestId || (isBlocker ? `report:${myName}:${state}` : null);
        const sent = await sendMessage({
          to: coord.name,
          subject: `Report: ${myName} (${state})`,
          body,
          priority,
          deliverMode: "wake_idle",
          requestId: alertRequestId ?? undefined,
        });
        notified = {
          coordinator: coord.name,
          message_id: sent.message_id,
          thread_id: sent.thread_id,
          deliver_mode: sent.deliver_mode,
          wake: sent.wake,
          ...(alertRequestId ? { request_id: alertRequestId } : {}),
        };
      }
    }

    const wokeCoord = Boolean(notified && WAKE_SUCCESS_REASONS.has(notified.wake));
    const next =
      state === "stuck" || state === "needs_input"
        ? wokeCoord
          ? "Status reported and coordinator woken. Pause and wait for a reply or user input; do not poll in a loop."
          : notified
            ? `Status reported and queued for coordinator (wake: ${notified.wake}). Pause and wait for a reply or user input; do not poll in a loop.`
            : "Status reported (no live coordinator found for this workstream). Pause and wait for user input; do not poll in a loop."
        : state === "waiting_for_children"
          ? "Marked as waiting_for_children. End your turn or work on independent items until delegated children report back."
          : "Status updated and logged.";

    return {
      name: myName,
      workstream: myWorkstream,
      state: myState,
      state_note: myStateNote,
      pr_url: myPrUrl,
      notified,
      ...(resolvedAlerts > 0 ? { resolved_alerts: resolvedAlerts } : {}),
      next,
    };
  }

  function listAgents(includeOffline = false, { workstream, includeWaiting = false } = {}) {
    const wsKey = workstream ? requireWorkstreamKey(db, workstream, { project }) : null;
    const wsFilter = wsKey ? new Set(workstreamFamily(db, wsKey)) : null;
    const rows = db.all("SELECT * FROM agents ORDER BY last_seen_at DESC");
    const now = Date.now();
    return rows
      .map((r) => {
        const online = isPidAlive(r.pid);
        const isSelf = r.id === sessionId;
        const item = {
          name: r.name,
          is_self: isSelf,
          online,
          pid: r.pid,
          harness: r.harness,
          role: r.role || "solo",
          workstream: r.workstream || null,
          workstream_emoji: r.workstream ? workstreamEmoji(r.workstream) : null,
          branch: r.branch,
          cwd: r.cwd,
          worktree_root: r.worktree_root || null,
          summary: r.summary,
          state: r.state || "idle",
          state_note: r.state_note || null,
          pr_url: r.pr_url || null,
          tmux_target: r.tmux_target || null,
          terminal_target: r.terminal_target || null,
          terminal_kind: r.tmux_target ? "tmux" : terminalKindLabel(r.terminal_target),
          watcher_active: Boolean(r.watcher_pid && isPidAlive(r.watcher_pid)),
          attention: r.attention || null,
          permission_mode: r.permission_mode || null,
          live_permission_mode: r.live_permission_mode || null,
          unread_count: countUnread(r.name),
          last_seen_iso: new Date(r.last_seen_at).toISOString(),
        };
        if (includeWaiting && !isSelf) {
          item.waiting = computeWaitingStatus(db, myName, r.name, r.last_seen_at, item.state, now);
        }
        return item;
      })
      .filter((a) => (includeOffline || a.online) && (!wsFilter || wsFilter.has(a.workstream)));
  }

  function whoami() {
    syncPermissionFromDb();
    keptWorkstream();
    return {
      name: myName,
      harness,
      role: myRole,
      permission_mode: myPermissionMode,
      live_permission_mode: myLivePermissionMode,
      workstream: myWorkstream,
      workstream_emoji: myWorkstream ? workstreamEmoji(myWorkstream) : null,
      project,
      cwd,
      worktree_root: worktreeRoot,
      branch,
      summary: mySummary,
      state: myState,
      state_note: myStateNote,
      pr_url: myPrUrl,
      tmux_target: tmuxTarget,
      terminal_target: terminalTarget,
      unread_count: countUnread(myName),
      db_path: db.path,
    };
  }

  if (opts.autoRegister !== false) {
    try {
      pruneStale();
    } catch {
      // Non-fatal
    }
    registerAutoDefault();
  }

  return {
    get name() {
      return myName;
    },
    get project() {
      return project;
    },
    get role() {
      return myRole;
    },
    get harness() {
      return harness;
    },
    get cwd() {
      return cwd;
    },
    get permissionMode() {
      return syncPermissionFromDb({ strict: true });
    },
    whoami,
    registerSelf,
    touchSelf,
    countUnread,
    fetchMessages,
    waitForMessages,
    sendMessage,
    reportStatus,
    listAgents,
    pruneStale,
  };
}
