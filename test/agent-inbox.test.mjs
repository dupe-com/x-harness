import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  computeMessageReceiptStatus,
  formatMessageReceiptLine,
  installCliShim,
  installSkills,
  installStatusLine,
  installVsCodeWakeExtension,
  listBundledSkills,
  listRecentMessages,
  parseSkillSkip,
  uninstallCliShim,
  uninstallSkills,
  uninstallVsCodeWakeExtension,
  withoutManagedHooks,
} from "../src/cli.mjs";
import { getWorkstreamStatus, listWorkstreamSessions, submitHumanAnswer, updateWorkstreamStatus } from "../src/coord.mjs";
import {
  extractReleaseNotes,
  findUnknownUpdateArgs,
  formatReleaseNotesText,
  formatVersionBanner,
  parseChangelog,
  readInstallState,
  runUpdateFlow,
} from "../src/update.mjs";
import {
  assertPermissionCeiling,
  computeSendNextHint,
  createInboxSession,
  lowerPermissionMode,
  normalizePermissionMode,
  outgoingPermissionCeiling,
  raisePermissionMode,
  recordHarnessPermissionMode,
  resolveRequestMessages,
  wakeProtectionMode,
} from "../src/core.mjs";
import {
  contextTierFor,
  DEFAULT_CONTEXT_RED_TOKENS,
  DEFAULT_CONTEXT_YELLOW_TOKENS,
  resolveContextThresholds,
} from "../src/context-tiers.mjs";
import { openDatabase } from "../src/db.mjs";
import {
  alertSequence,
  blockedAlertText,
  formatOsc9,
  mostUrgent,
} from "../src/agent-alerts.mjs";
import {
  claudeConfigDirs,
  ancestorPids,
  contextTokensFromTranscript,
  formatHandoffCandidates,
  handoffPathCommand,
  listHandoffCandidates,
} from "../src/handoff-all.mjs";
import {
  buildDelegateCommand,
  cancelDelegation,
  getDelegationStatus,
  parseDelegateOutput,
  resolveDelegatedPermissionMode,
  startDelegation,
} from "../src/delegate.mjs";
import { agyRemoteControlEnabled, enableWhenPromptShows, promptMarker } from "../src/agy-remote-control.mjs";
import {
  buildLaunchPlan,
  buildWindowTitle,
  findTmuxPlacement,
  ensureWorktree,
  resolveWorktreeTarget,
} from "../src/launcher.mjs";
import { ALL_TOOLS, createToolDispatcher, getExposedTools, searchTools } from "../src/mcp-server.mjs";
import {
  claudeProjectSlug,
  computeHandoffDirName,
  consumeAndFormatHandoffContext,
  evaluateMemoryBudget,
  findHandoffForCwd,
  formatMemorySessionContext,
  isSharedHandoffDir,
  linkProjectMemory,
  MEMORY_MAX_LINES,
  rotateHandoffPath,
  sanitizeRepoId,
} from "../src/memory.mjs";
import {
  DIGEST_MAX_LINES,
  LANES_PER_DAY,
  LANES_PER_WS,
  PUSH_AFTER_MS,
  recordOrchAction,
  renderOrchDigest,
  RETRY_AFTER_MS,
  runOrchCheck,
  STUCK_AFTER_MS,
} from "../src/orch-gate.mjs";
import {
  emitOsc7501,
  formatOsc7501,
  isOsc7501Enabled,
  mapAgentStateToOsc7501,
  wrapTmuxPassthrough,
} from "../src/osc7501.mjs";
import { diffPrSnapshot, normalizePrSnapshot, pollTrackedPrs } from "../src/pr-watch.mjs";
import { BRIEF_VERSION, formatSitrepStatusLines, sanitizeBriefLines, splitBriefParts } from "../src/sitrep.mjs";
import { formatStatusLine, saveRateLimits } from "../src/statusline.mjs";
import { formatPlainTriage, guessKind, needsConfirm, tomorrowNine } from "../src/triage.mjs";
import {
  bareNameShared,
  bucketForAgent,
  extractTmuxPaneId,
  findTmuxPaneByPid,
  findUniqueTmuxPaneForHarness,
  groupAgentsByBucket,
  hasUserDraftInPane,
  askWorkWhere,
  inferRole,
  inferWorkstream,
  inferWorkstreamKey,
  isPaneIdleForNudge,
  isPaneSafeForHookIdleNudge,
  isPaneSafeToInterrupt,
  isPaneVerifiedForAgent,
  projectOf,
  nudgeIdleTmuxPane,
  requireWorkstreamKey,
  coordinatorRouteKey,
  resolveWorkstreamKey,
  STATUS_BUCKET_ORDER,
  stripAnsi,
  stripDimAnsi,
  whereIs,
  workstreamEmoji,
  worktreeFolderOf,
  worktreeRootOf,
} from "../src/workstream.mjs";
import { migrateWorkstreamKeys } from "../src/migrate-keys.mjs";
import {
  detectControllingTtyAndShellPid,
  detectTerminalTarget,
  findUniqueTerminalTargetForHarness,
  isTtyVerifiedForAgent,
  nudgeTerminalTarget,
  parseTerminalTarget,
  resolveWakeQueueDir,
  terminalKindLabel,
} from "../src/wake.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Hooks spawned by these tests must never touch the tmux server (or pane) the
// test run happens to sit in: they would mark real panes and alert real clients.
delete process.env.TMUX;
delete process.env.TMUX_PANE;
delete process.env.CLAUDE_PID;
delete process.env.ITERM_SESSION_ID;
delete process.env.TERM_PROGRAM;
delete process.env.TERM_SESSION_ID;
delete process.env.VSCODE_IPC_HOOK_CLI;
// Same for the Claude config dir: rate-limit tests would read and write the real one.
delete process.env.CLAUDE_CONFIG_DIR;

const BIN = resolve(__dirname, "..", "bin", "x-harness.mjs");
const LEGACY_BIN = resolve(__dirname, "..", "bin", "agent-inbox.mjs");
const RUNTIME = process.execPath;
const DB_PATH = join(tmpdir(), `x-harness-test-${process.pid}.db`);

function cleanupDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(DB_PATH + suffix, { force: true });
  }
}

// A stand-in for worktools' `work where --json`, so tests never depend on this machine's
// `work` or on the checkout folder's name. This checkout (where the MCP test servers run) is
// project "testproj"; every other folder is "outside", which exercises the fallback rules.
const STUB_DIR = mkdtempSync(join(tmpdir(), "x-harness-work-stub-"));
const WORK_STUB = join(STUB_DIR, "work");
writeFileSync(
  WORK_STUB,
  `#!${process.execPath}
const p = process.argv[3] || process.cwd();
const home = process.env.WORK_STUB_HOME || "";
const outside = !home || !(p === home || p.startsWith(home + "/"));
const base = { path: p, project: null, kind: "outside", role: null, root: null, main: null, worktree: null, folder: null, ws: null, key: null, runs: null };
process.stdout.write(JSON.stringify(outside ? base : { ...base, project: "testproj", kind: "main", root: p, main: p, worktree: p, folder: p.split("/").pop() }));
`,
  { mode: 0o755 }
);
process.env.X_HARNESS_WORK_BIN = WORK_STUB;
process.env.WORK_STUB_HOME = realpathSync(resolve(__dirname, ".."));

cleanupDb();

class McpClient {
  constructor(harness, binPath = BIN, extraEnv = {}) {
    this.proc = spawn(RUNTIME, [binPath, "serve"], {
      env: {
        ...process.env,
        X_HARNESS_DB: DB_PATH,
        X_HARNESS_HARNESS: harness,
        X_HARNESS_NO_AUTO_WAKE: "1",
        ...extraEnv,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
    this.buf = "";
    this.proc.stderr.on("data", (d) => {
      const s = String(d);
      if (!s.includes("ExperimentalWarning")) {
        process.stderr.write(`[${harness} stderr] ${s}`);
      }
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => {
      this.buf += chunk;
      let idx;
      while ((idx = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, idx).trim();
        this.buf = this.buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id === undefined && msg.method) {
          this.notifications.push(msg);
          continue;
        }
        const cb = this.pending.get(msg.id);
        if (cb) {
          this.pending.delete(msg.id);
          cb(msg);
        }
      }
    });
  }

  request(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolvePromise) => {
      this.pending.set(id, resolvePromise);
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async callTool(name, args = {}) {
    const res = await this.request("tools/call", { name, arguments: args });
    assert.ok(!res.error, `JSON-RPC error: ${JSON.stringify(res.error)}`);
    const text = res.result.content[0].text;
    return {
      isError: Boolean(res.result.isError),
      data: res.result.isError ? text : JSON.parse(text),
    };
  }

  close() {
    this.proc.stdin.end();
  }
}

const agy1 = new McpClient("agy");
const agy2 = new McpClient("agy", LEGACY_BIN); // Verify legacy agent-inbox.mjs shim works identically
const claude = new McpClient("claude");

try {
  // 1. Handshake & role-scoped progressive tool listing
  const init = await agy1.request("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.serverInfo.name, "x-harness");
  assert.equal(init.result.capabilities.tools.listChanged, true);
  await agy2.request("initialize", { protocolVersion: "2025-03-26" });
  await claude.request("initialize", { protocolVersion: "2025-03-26" });

  // Solo session sees only core tools (12), keeping coord_*/orch_* out of prompt bloat
  const listedSolo = await agy1.request("tools/list");
  assert.equal(listedSolo.result.tools.length, 12);
  const soloNames = new Set(listedSolo.result.tools.map((t) => t.name));
  assert.ok(soloNames.has("inbox_delegate") && soloNames.has("xharness_tool_search"));
  assert.ok(!soloNames.has("coord_status") && !soloNames.has("orch_check"));

  // Explicit tool search unlocks orch_* dynamically and emits list_changed
  const searchRes = await agy1.callTool("xharness_tool_search", { query: "orch" });
  assert.equal(searchRes.isError, false);
  assert.ok(searchRes.data.tools.some((t) => t.name === "orch_check"));
  const listedAfterSearch = await agy1.request("tools/list");
  const afterSearchNames = new Set(listedAfterSearch.result.tools.map((t) => t.name));
  assert.ok(afterSearchNames.has("orch_check") && afterSearchNames.has("orch_record") && afterSearchNames.has("orch_digest"));
  const orchCheckTool = listedAfterSearch.result.tools.find((t) => t.name === "orch_check");
  const orchRecordTool = listedAfterSearch.result.tools.find((t) => t.name === "orch_record");
  assert.ok(orchCheckTool.description.includes("<=10 lanes/ws"));
  assert.ok(!orchCheckTool.description.includes("3/ws") && !orchCheckTool.description.includes("10/day"));
  assert.ok(orchRecordTool.description.includes("10 lanes/ws"));
  assert.ok(!orchRecordTool.description.includes("3 lanes/ws") && !orchRecordTool.description.includes("10 lanes/day"));
  assert.ok(agy1.notifications.some((n) => n.method === "notifications/tools/list_changed"));

  // 2. Concurrent startup auto-naming: clean suffix (-2) with no truncation/crash
  const w1 = await agy1.callTool("inbox_whoami");
  const w2 = await agy2.callTool("inbox_whoami");
  assert.notEqual(w1.data.name, w2.data.name);
  assert.ok(w1.data.name.startsWith("agy-"));
  assert.ok(w2.data.name.startsWith("agy-"));
  assert.ok(
    w1.data.name.endsWith("-2") || w2.data.name.endsWith("-2"),
    `Expected one collision suffix -2, got: ${w1.data.name}, ${w2.data.name}`
  );
  agy2.close();

  // 3. Explicit register with role/workstream + live collision guard
  await agy1.callTool("inbox_register", {
    name: "agy-review",
    summary: "Coordinating chat workstream",
    role: "coordinator",
    workstream: "chat",
  });
  // Registering as coordinator automatically unlocks coord_* tools
  const listedCoord = await agy1.request("tools/list");
  const coordToolNames = new Set(listedCoord.result.tools.map((t) => t.name));
  assert.ok(
    coordToolNames.has("coord_status") &&
      coordToolNames.has("coord_board") &&
      coordToolNames.has("coord_sessions")
  );
  assert.equal(listedCoord.result.tools.length, ALL_TOOLS.length);
  await claude.callTool("inbox_register", {
    name: "claude-api",
    summary: "Building endpoint",
    role: "builder",
    workstream: "chat",
  });
  const dup = await claude.callTool("inbox_register", { name: "agy-review" });
  assert.equal(dup.isError, true);

  // 3b. Workstream inference & deterministic emoji
  assert.equal(inferWorkstream("/repo/branches/chat-neon-review"), "chat");
  assert.equal(inferRole("/repo/branches/chat-coord"), "coordinator");
  assert.equal(inferRole("/repo/branches/orchestrator"), "orchestrator");
  assert.equal(inferRole("/repo/branches/chat-neon-review"), "builder");
  assert.equal(workstreamEmoji("chat"), workstreamEmoji("chat"));

  // 4. Send + wait_for_reply_seconds in a single tool call + who-owes-whom tracking
  const sendAndWait = agy1.callTool("inbox_send", {
    to: "claude-api",
    subject: "One-shot RPC",
    body: "Ready for review?",
    wait_for_reply_seconds: 5,
  });
  await new Promise((r) => setTimeout(r, 250));
  const incoming = await claude.callTool("inbox_check");
  assert.equal(incoming.data.count, 1);
  assert.equal(incoming.data.messages[0].body, "Ready for review?");

  const replyRes = await claude.callTool("inbox_send", {
    to: "agy-review",
    thread_id: incoming.data.messages[0].thread_id,
    body: "Yes, ready now!",
  });
  // Sender is actively blocked in wait_for_reply_seconds -> detected as watcher, no redundant tmux nudge
  assert.equal(replyRes.data.wake, "watcher");

  const rpcRes = await sendAndWait;
  assert.equal(rpcRes.data.reply.timed_out, false);
  assert.equal(rpcRes.data.reply.messages[0].body, "Yes, ready now!");

  // Who-owes-whom: claude-api replied last, so agy-review owes claude-api a reply
  const agentList = await agy1.callTool("inbox_list_agents", { workstream: "chat" });
  const peerEntry = agentList.data.agents.find((a) => a.name === "claude-api");
  assert.equal(peerEntry.role, "builder");
  assert.equal(peerEntry.workstream, "testproj/chat");
  assert.equal(peerEntry.waiting.tone, "owe");

  // 4b. Builder inbox_report updates state, logs board event, and notifies live coordinator
  const reportRes = await claude.callTool("inbox_report", {
    state: "stuck",
    note: "Blocked on schema migration",
    pr_url: "https://github.com/dupe-com/x-harness/pull/1",
  });
  assert.equal(reportRes.data.state, "stuck");
  assert.equal(reportRes.data.notified?.coordinator, "agy-review");
  const coordInbox = await agy1.callTool("inbox_check");
  assert.equal(coordInbox.data.count, 1);
  assert.equal(coordInbox.data.messages[0].priority, "urgent");
  assert.ok(coordInbox.data.messages[0].body.includes("Blocked on schema migration"));

  // 5. Background `x-harness watch` exits 0 immediately when a message lands
  const watchProc = spawn(RUNTIME, [BIN, "watch", "--name", "agy-review", "--timeout", "5"], {
    env: { ...process.env, X_HARNESS_DB: DB_PATH },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let watchStdout = "";
  watchProc.stdout.setEncoding("utf8");
  watchProc.stdout.on("data", (d) => (watchStdout += d));
  const watchDone = new Promise((resolveExit) => watchProc.on("exit", resolveExit));

  await new Promise((r) => setTimeout(r, 250));
  await claude.callTool("inbox_send", { to: "agy-review", body: "Wake up!" });
  const watchCode = await watchDone;
  assert.equal(watchCode, 0);
  const watchPayload = JSON.parse(watchStdout);
  assert.equal(watchPayload.count, 1);
  assert.equal(watchPayload.messages[0].body, "Wake up!");

  // 6. Broadcast reaches peers, not sender
  await agy1.callTool("inbox_send", { to: "*", body: "Preview deployed" });
  const selfCheck = await agy1.callTool("inbox_check");
  assert.equal(selfCheck.data.count, 0);
  const peerCheck = await claude.callTool("inbox_check");
  assert.equal(peerCheck.data.count, 1);
  assert.equal(peerCheck.data.messages[0].body, "Preview deployed");

  // 7. Lifecycle hooks (`PreInvocation`, `Stop`, `UserPromptSubmit`, `PreToolUse`, `SessionStart`)
  const EMPTY_HANDOFF_DIR = join(tmpdir(), `x-harness-empty-handoff-${process.pid}`);
  const runHookCmd = (args, stdinObj, extraEnv = {}) =>
    new Promise((resolveHook, rejectHook) => {
      const p = spawn(RUNTIME, [BIN, "hook", ...args], {
        env: { ...process.env, X_HARNESS_DB: DB_PATH, X_HARNESS_HANDOFF_DIR: EMPTY_HANDOFF_DIR, ...extraEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.setEncoding("utf8");
      p.stderr.setEncoding("utf8");
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", rejectHook);
      p.on("exit", (code) => {
        const trimmed = out.trim();
        let data = null;
        if (trimmed) {
          try {
            data = JSON.parse(trimmed);
          } catch {
            data = null;
          }
        }
        resolveHook({
          code,
          raw: trimmed,
          stderr: err.trim(),
          data,
        });
      });
      p.stdin.end(JSON.stringify(stdinObj));
    });

  // 7a. No unread -> {}
  const emptyHook = await runHookCmd(["--harness", "agy"], {
    hookEventName: "PreInvocation",
    invocationNum: 1,
    cwd: process.cwd(),
  });
  assert.equal(emptyHook.code, 0);
  assert.deepEqual(emptyHook.data, {});

  // 7b. Unread message for agy -> injects systemMessage on invocationNum=1, skips invocationNum=2, does not mark read
  await claude.callTool("inbox_send", {
    to: "agy-review",
    subject: "Hook test",
    body: "Please check src/api.mjs",
  });
  const agyHook1 = await runHookCmd(["--harness", "agy"], {
    hookEventName: "PreInvocation",
    invocationNum: 1,
    cwd: process.cwd(),
  });
  assert.equal(agyHook1.code, 0);
  const injected = agyHook1.data.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
  assert.ok(injected.includes("claude-api"));
  assert.ok(injected.includes("Hook test"));
  assert.ok(injected.includes("Please check src/api.mjs"));

  const agyHook2 = await runHookCmd(["--harness", "agy"], {
    hookEventName: "PreInvocation",
    invocationNum: 2,
    cwd: process.cwd(),
  });
  assert.equal(agyHook2.code, 0);
  assert.deepEqual(agyHook2.data, {});

  // Stop hook does NOT re-nag about a message already surfaced by PreInvocation
  const agyStopNoDup = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: false,
    cwd: process.cwd(),
  });
  assert.equal(agyStopNoDup.code, 0);
  assert.deepEqual(agyStopNoDup.data, {});

  // A new message arriving mid-turn (unsurfaced) IS caught by Stop; continuationActive=true returns {}
  await claude.callTool("inbox_send", {
    to: "agy-review",
    subject: "Mid-turn follow-up",
    body: "Also check src/db.mjs",
  });
  const agyStop = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: false,
    cwd: process.cwd(),
  });
  assert.equal(agyStop.code, 0);
  assert.equal(agyStop.data.decision, "continue");
  assert.ok(agyStop.data.reason.includes("Mid-turn follow-up"));
  assert.ok(agyStop.data.reason.includes("autonomously"));

  const agyStopLoop = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: true,
    cwd: process.cwd(),
  });
  assert.equal(agyStopLoop.code, 0);
  assert.deepEqual(agyStopLoop.data, {});

  // Peek is non-destructive (both the prompt-surfaced and mid-turn messages remain unread until inbox_check)
  const agyAfterHook = await agy1.callTool("inbox_check");
  assert.equal(agyAfterHook.data.count, 2);

  // 7c. Claude UserPromptSubmit + Stop (deduped for already-surfaced, catches mid-turn) + stop_hook_active loop guard
  await agy1.callTool("inbox_send", {
    to: "claude-api",
    subject: "Claude hook",
    body: "CI is green",
  });
  const claudeHook = await runHookCmd(["--harness", "claude", "--event", "UserPromptSubmit"], {
    hook_event_name: "UserPromptSubmit",
    cwd: process.cwd(),
  });
  assert.equal(claudeHook.code, 0);
  assert.equal(claudeHook.data.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
  assert.ok(claudeHook.data.hookSpecificOutput?.additionalContext?.includes("CI is green"));

  // Already surfaced by UserPromptSubmit -> Stop does NOT double-nag
  const claudeStopNoDup = await runHookCmd(["--harness", "claude", "--event", "Stop"], {
    hook_event_name: "Stop",
    stop_hook_active: false,
    cwd: process.cwd(),
  });
  assert.equal(claudeStopNoDup.code, 0);
  assert.deepEqual(claudeStopNoDup.data, {});

  // New message arriving mid-turn IS caught by Stop
  await agy1.callTool("inbox_send", {
    to: "claude-api",
    subject: "Mid-turn ping",
    body: "Deploy finished",
  });
  const claudeStop = await runHookCmd(["--harness", "claude", "--event", "Stop"], {
    hook_event_name: "Stop",
    stop_hook_active: false,
    cwd: process.cwd(),
  });
  assert.equal(claudeStop.code, 0);
  assert.equal(claudeStop.data.decision, "block");
  assert.ok(claudeStop.data.reason.includes("Deploy finished"));

  const claudeStopLoop = await runHookCmd(["--harness", "claude", "--event", "Stop"], {
    hook_event_name: "Stop",
    stop_hook_active: true,
    cwd: process.cwd(),
  });
  assert.equal(claudeStopLoop.code, 0);
  assert.deepEqual(claudeStopLoop.data, {});

  // 7d. Regression: Stop hook does NOT block on a different live session's unread in the same cwd
  const siblingWrapper = spawn(
    RUNTIME,
    [
      "-e",
      `import { spawn, spawnSync } from "node:child_process";
       const child = spawn(${JSON.stringify(RUNTIME)}, [${JSON.stringify(BIN)}, "serve"], {
         env: process.env,
         stdio: ["pipe", "pipe", "pipe"],
       });
       process.stdin.pipe(child.stdin);
       child.stdout.pipe(process.stdout);
       child.on("exit", (c) => process.exit(c ?? 0));`,
    ],
    {
      env: { ...process.env, X_HARNESS_DB: DB_PATH, X_HARNESS_HARNESS: "agy" },
      stdio: ["pipe", "pipe", "pipe"],
    }
  );
  const sendRpc = (proc, id, method, params = {}) =>
    new Promise((res) => {
      let buf = "";
      const onData = (chunk) => {
        buf += String(chunk);
        let idx;
        while ((idx = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.id === id) {
            proc.stdout.off("data", onData);
            res(msg);
          }
        }
      };
      proc.stdout.on("data", onData);
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  try {
    await sendRpc(siblingWrapper, 1, "initialize", { protocolVersion: "2025-03-26" });
    await sendRpc(siblingWrapper, 2, "tools/call", {
      name: "inbox_register",
      arguments: { name: "agy-sibling", summary: "Different host session in same cwd" },
    });
    await claude.callTool("inbox_send", { to: "agy-sibling", body: "Only for sibling" });

    const agyStopNoLeak = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
      hookEventName: "Stop",
      continuationActive: false,
      cwd: process.cwd(),
    });
    assert.equal(agyStopNoLeak.code, 0);
    assert.deepEqual(agyStopNoLeak.data, {});
  } finally {
    siblingWrapper.kill();
  }

  // 8. Canonical ~/.agents/skills + harness symlink installer (standard & dotfiles-symlinked home)
  const testHomeStd = join(tmpdir(), `x-harness-home-std-${process.pid}`);
  const testHomeDot = join(tmpdir(), `x-harness-home-dot-${process.pid}`);
  try {
    mkdirSync(join(testHomeStd, ".claude", "skills", "x-harness"), { recursive: true });
    writeFileSync(join(testHomeStd, ".claude", "skills", "x-harness", "SKILL.md"), "old copy");
    mkdirSync(join(testHomeStd, ".codex"), { recursive: true });

    const r1 = installSkills({ home: testHomeStd, selectedHarnesses: ["claude", "codex"] });
    assert.ok(r1.some((x) => x.mode === "canonical"));
    const claudeLink = join(testHomeStd, ".claude", "skills", "x-harness");
    const codexLink = join(testHomeStd, ".codex", "skills", "x-harness");
    const canonicalSkill = join(testHomeStd, ".agents", "skills", "x-harness");
    assert.equal(lstatSync(claudeLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(claudeLink), "../../.agents/skills/x-harness");
    assert.equal(realpathSync(claudeLink), realpathSync(canonicalSkill));
    assert.equal(lstatSync(codexLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(codexLink), "../../.agents/skills/x-harness");
    assert.equal(realpathSync(codexLink), realpathSync(canonicalSkill));

    installSkills({ home: testHomeStd, selectedHarnesses: ["claude", "codex"] });
    assert.equal(readlinkSync(claudeLink), "../../.agents/skills/x-harness");

    const removed = uninstallSkills({ home: testHomeStd });
    assert.ok(removed.length >= 3);
    assert.equal(existsSync(claudeLink), false);
    assert.equal(existsSync(codexLink), false);
    assert.equal(existsSync(canonicalSkill), false);

    // 8c. CLI shim in ~/.local/bin/x-harness
    mkdirSync(join(testHomeStd, ".local", "bin"), { recursive: true });
    const shim1 = installCliShim({ home: testHomeStd, binPath: BIN });
    assert.equal(shim1.status, "linked");
    assert.equal(realpathSync(shim1.dest), realpathSync(BIN));
    const shim2 = installCliShim({ home: testHomeStd, binPath: BIN });
    assert.equal(shim2.status, "already_linked");
    const shimRemoved = uninstallCliShim({ home: testHomeStd, binPath: BIN });
    assert.ok(shimRemoved);
    assert.equal(existsSync(shim1.dest), false);

    // 8b. Dotfiles-symlinked home
    const dotAgents = join(testHomeDot, "dotfiles", "dot-agents", "skills");
    const dotClaude = join(testHomeDot, "dotfiles", "claude", "skills");
    mkdirSync(dotAgents, { recursive: true });
    mkdirSync(dotClaude, { recursive: true });
    mkdirSync(join(testHomeDot, ".agents"), { recursive: true });
    mkdirSync(join(testHomeDot, ".claude"), { recursive: true });
    mkdirSync(join(testHomeDot, ".codex"), { recursive: true });
    symlinkSync(dotAgents, join(testHomeDot, ".agents", "skills"), "dir");
    symlinkSync(dotClaude, join(testHomeDot, ".claude", "skills"), "dir");

    installSkills({ home: testHomeDot, selectedHarnesses: ["claude", "codex"] });
    const dotClaudeLink = join(testHomeDot, ".claude", "skills", "x-harness");
    const dotCodexLink = join(testHomeDot, ".codex", "skills", "x-harness");
    const dotCanonical = join(testHomeDot, ".agents", "skills", "x-harness");
    assert.equal(lstatSync(dotClaudeLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(dotClaudeLink), "../../dot-agents/skills/x-harness");
    assert.equal(realpathSync(dotClaudeLink), realpathSync(dotCanonical));
    assert.equal(lstatSync(dotCodexLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(dotCodexLink), "../../.agents/skills/x-harness");
    assert.equal(realpathSync(dotCodexLink), realpathSync(dotCanonical));
  } finally {
    rmSync(testHomeStd, { recursive: true, force: true });
    rmSync(testHomeDot, { recursive: true, force: true });
  }

  // 8d. Per-skill harness skipping (x-harness-skip) and keeping a user's own skill folder
  assert.deepEqual(parseSkillSkip("---\nname: a\n---\nbody"), { skip: [], invalid: [] });
  assert.deepEqual(parseSkillSkip("no frontmatter\nx-harness-skip: claude"), { skip: [], invalid: [] });
  assert.deepEqual(parseSkillSkip("---\nname: a\nmetadata:\n  x-harness-skip: claude\n---\n"), {
    skip: ["claude"],
    invalid: [],
  });
  assert.deepEqual(parseSkillSkip('---\nmetadata:\n  x-harness-skip: "Claude, claude"\n---'), {
    skip: ["claude"],
    invalid: [],
  });
  assert.deepEqual(parseSkillSkip("---\nx-harness-skip: claude cursor opencode\n---"), {
    skip: ["claude"],
    invalid: ["cursor", "opencode"],
  });
  assert.deepEqual(parseSkillSkip("---\nx-harness-skip: [claude, codex, agy, nope]\n---"), {
    skip: ["claude"],
    invalid: ["codex", "agy", "nope"],
  });
  assert.deepEqual(parseSkillSkip("---\nx-harness-skip:\n---"), { skip: [], invalid: [] });
  // An empty value must not swallow the next line, and a trailing comment is not a value.
  assert.deepEqual(parseSkillSkip("---\nmetadata:\n  x-harness-skip:\n  tags: claude\n---"), { skip: [], invalid: [] });
  assert.deepEqual(parseSkillSkip("---\nx-harness-skip: claude # keep the built-in\n---"), {
    skip: ["claude"],
    invalid: [],
  });

  const skipHome = join(tmpdir(), `x-harness-home-skip-${process.pid}`);
  const skipRoot = join(tmpdir(), `x-harness-skills-skip-${process.pid}`);
  try {
    const writeSkill = (name, fm = "") => {
      mkdirSync(join(skipRoot, name), { recursive: true });
      writeFileSync(join(skipRoot, name, "SKILL.md"), `---\nname: ${name}\ndescription: test\n${fm}---\nbody\n`);
    };
    writeSkill("everywhere");
    writeSkill("not-claude");
    writeSkill("bad-skip", "metadata:\n  x-harness-skip: codex, bogus\n");
    mkdirSync(join(skipHome, ".claude", "skills"), { recursive: true });
    mkdirSync(join(skipHome, ".codex"), { recursive: true });
    // The user's own skill folder with the same name as a bundled one.
    mkdirSync(join(skipHome, ".claude", "skills", "everywhere"), { recursive: true });
    writeFileSync(join(skipHome, ".claude", "skills", "everywhere", "SKILL.md"), "user's own");

    // First install: not-claude has no skip yet, so it gets a Claude link.
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    const notClaudeLink = join(skipHome, ".claude", "skills", "not-claude");
    assert.equal(lstatSync(notClaudeLink).isSymbolicLink(), true);

    // The user's folder was moved aside, not deleted.
    const everywhereLink = join(skipHome, ".claude", "skills", "everywhere");
    assert.equal(lstatSync(everywhereLink).isSymbolicLink(), true);
    const backups = readdirSync(join(skipHome, ".agents", "skill-backups", "claude"));
    assert.equal(backups.length, 1);
    assert.ok(backups[0].startsWith("everywhere-"));
    assert.equal(
      readFileSync(join(skipHome, ".agents", "skill-backups", "claude", backups[0], "SKILL.md"), "utf8"),
      "user's own",
    );

    // Now not-claude skips Claude: the old x-harness link goes, the shared copy and Codex stay.
    writeSkill("not-claude", "metadata:\n  x-harness-skip: claude\n");
    const listed = listBundledSkills(skipRoot);
    assert.deepEqual(listed.find((x) => x.name === "not-claude").skipHarnesses, ["claude"]);
    const r2 = installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(existsSync(notClaudeLink), false);
    assert.ok(r2.some((x) => x.skill === "not-claude" && x.harness === "claude" && x.mode === "skipped" && x.removedLink));
    assert.ok(existsSync(join(skipHome, ".agents", "skills", "not-claude", "SKILL.md")));
    assert.equal(lstatSync(join(skipHome, ".codex", "skills", "not-claude")).isSymbolicLink(), true);

    // Values that can't be honoured are reported and otherwise ignored.
    const ignored = r2.filter((x) => x.skill === "bad-skip" && x.mode === "skip-ignored").map((x) => x.harness);
    assert.deepEqual(ignored.sort(), ["bogus", "codex"]);
    assert.equal(lstatSync(join(skipHome, ".claude", "skills", "bad-skip")).isSymbolicLink(), true);
    assert.equal(lstatSync(join(skipHome, ".codex", "skills", "bad-skip")).isSymbolicLink(), true);

    // A skipped harness never loses a real folder of the user's.
    rmSync(join(skipHome, ".agents", "skill-backups"), { recursive: true, force: true });
    mkdirSync(notClaudeLink, { recursive: true });
    writeFileSync(join(notClaudeLink, "SKILL.md"), "user's own not-claude");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(readFileSync(join(notClaudeLink, "SKILL.md"), "utf8"), "user's own not-claude");
    assert.equal(existsSync(join(skipHome, ".agents", "skill-backups")), false);

    // Reinstalling over our own link makes no new backup.
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(existsSync(join(skipHome, ".agents", "skill-backups")), false);

    // Nor does replacing x-harness's own earlier copy-install (it carries the marker file), even
    // when the skill's text changed since.
    const codexEverywhere = join(skipHome, ".codex", "skills", "everywhere");
    unlinkSync(codexEverywhere);
    mkdirSync(codexEverywhere, { recursive: true });
    writeFileSync(join(codexEverywhere, "SKILL.md"), "an older version");
    writeFileSync(join(codexEverywhere, ".x-harness-copy"), "");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(lstatSync(codexEverywhere).isSymbolicLink(), true);
    assert.equal(existsSync(join(skipHome, ".agents", "skill-backups")), false);

    // A user's copy with the same SKILL.md but no marker (plus files of their own) is backed up whole.
    unlinkSync(codexEverywhere);
    cpSync(join(skipHome, ".agents", "skills", "everywhere"), codexEverywhere, { recursive: true });
    writeFileSync(join(codexEverywhere, "team-notes.md"), "mine");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(lstatSync(codexEverywhere).isSymbolicLink(), true);
    const codexBackups = readdirSync(join(skipHome, ".agents", "skill-backups", "codex"));
    assert.equal(codexBackups.length, 1);
    assert.equal(readFileSync(join(skipHome, ".agents", "skill-backups", "codex", codexBackups[0], "team-notes.md"), "utf8"), "mine");
    rmSync(join(skipHome, ".agents", "skill-backups"), { recursive: true, force: true });

    // Under a skipped harness, x-harness's own copy-install is removed; a user's folder is kept and
    // reported as still visible.
    const notClaudeOwn = join(skipHome, ".claude", "skills", "not-claude");
    const keepUser = readFileSync(join(notClaudeOwn, "SKILL.md"), "utf8");
    rmSync(notClaudeOwn, { recursive: true, force: true });
    mkdirSync(notClaudeOwn, { recursive: true });
    writeFileSync(join(notClaudeOwn, "SKILL.md"), "old x-harness copy");
    writeFileSync(join(notClaudeOwn, ".x-harness-copy"), "");
    const r3 = installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(existsSync(notClaudeOwn), false);
    assert.ok(r3.some((x) => x.skill === "not-claude" && x.harness === "claude" && x.removedLink === notClaudeOwn));
    mkdirSync(notClaudeOwn, { recursive: true });
    writeFileSync(join(notClaudeOwn, "SKILL.md"), keepUser);
    const r4 = installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.ok(r4.some((x) => x.skill === "not-claude" && x.harness === "claude" && x.stillVisible === notClaudeOwn));
    assert.equal(readFileSync(join(notClaudeOwn, "SKILL.md"), "utf8"), keepUser);

    // Uninstall removes every x-harness link in every harness, whatever the skip list says,
    // and leaves the user's own folder.
    symlinkSync(join("..", "..", ".agents", "skills", "not-claude"), join(skipHome, ".codex", "skills", "stray"), "dir");
    uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.equal(existsSync(join(skipHome, ".codex", "skills", "not-claude")), false);
    assert.equal(existsSync(join(skipHome, ".claude", "skills", "everywhere")), false);
    assert.equal(existsSync(join(skipHome, ".agents", "skills", "not-claude")), false);
    assert.equal(readFileSync(join(notClaudeLink, "SKILL.md"), "utf8"), "user's own not-claude");

    // The shared folder ~/.agents/skills/<name>. A user's own version is copied to a backup before
    // init overwrites the bundled files, and files x-harness didn't write are never removed.
    rmSync(join(skipHome, ".agents", "skill-backups"), { recursive: true, force: true });
    const sharedEverywhere = join(skipHome, ".agents", "skills", "everywhere");
    const sharedBackupsDir = join(skipHome, ".agents", "skill-backups", "agents");
    rmSync(sharedEverywhere, { recursive: true, force: true });
    mkdirSync(sharedEverywhere, { recursive: true });
    writeFileSync(join(sharedEverywhere, "SKILL.md"), "an agy user's own everywhere");
    writeFileSync(join(sharedEverywhere, "notes.md"), "user notes");
    const r5 = installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.ok(r5.some((x) => x.skill === "everywhere" && x.mode === "canonical" && x.backedUp));
    const sharedBackups = readdirSync(sharedBackupsDir);
    assert.equal(sharedBackups.length, 1);
    assert.equal(readFileSync(join(sharedBackupsDir, sharedBackups[0], "SKILL.md"), "utf8"), "an agy user's own everywhere");
    assert.equal(readFileSync(join(sharedEverywhere, "SKILL.md"), "utf8"), readFileSync(join(skipRoot, "everywhere", "SKILL.md"), "utf8"));
    assert.equal(readFileSync(join(sharedEverywhere, "notes.md"), "utf8"), "user notes");
    assert.match(readFileSync(join(sharedEverywhere, ".x-harness-shared"), "utf8"), /^SKILL\.md$/m);

    // With the manifest in place: no new backup, a file the bundle dropped goes, others stay.
    mkdirSync(join(sharedEverywhere, "refs"), { recursive: true });
    writeFileSync(join(sharedEverywhere, "refs", "old.md"), "no longer bundled");
    writeFileSync(join(sharedEverywhere, ".x-harness-shared"), "SKILL.md\nrefs/old.md\n");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(existsSync(join(sharedEverywhere, "refs")), false);
    assert.equal(readFileSync(join(sharedEverywhere, "notes.md"), "utf8"), "user notes");
    assert.equal(readdirSync(sharedBackupsDir).length, 1);

    // Uninstall removes only the manifest's files, so a folder with other files is kept.
    const rKept = uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.ok(rKept.some((x) => x.skill === "everywhere" && x.kind === "kept"));
    assert.equal(existsSync(join(sharedEverywhere, "SKILL.md")), false);
    assert.equal(existsSync(join(sharedEverywhere, ".x-harness-shared")), false);
    assert.equal(readFileSync(join(sharedEverywhere, "notes.md"), "utf8"), "user notes");

    // Another tool's files in an unmarked folder with the bundled SKILL.md (the handoff skill and
    // its hook script): no backup, and the script survives two inits and an uninstall.
    rmSync(join(skipHome, ".agents", "skill-backups"), { recursive: true, force: true });
    cpSync(join(skipRoot, "everywhere", "SKILL.md"), join(sharedEverywhere, "SKILL.md"));
    rmSync(join(sharedEverywhere, "notes.md"));
    writeFileSync(join(sharedEverywhere, "pickup.sh"), "#!/bin/sh\n");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(existsSync(join(skipHome, ".agents", "skill-backups")), false);
    assert.equal(readFileSync(join(sharedEverywhere, "pickup.sh"), "utf8"), "#!/bin/sh\n");
    uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.equal(readFileSync(join(sharedEverywhere, "pickup.sh"), "utf8"), "#!/bin/sh\n");

    // Uninstall without a manifest leaves the folder alone, even a file that matches the bundle.
    writeFileSync(join(sharedEverywhere, "SKILL.md"), "user's own again");
    uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.equal(readFileSync(join(sharedEverywhere, "SKILL.md"), "utf8"), "user's own again");
    cpSync(join(skipRoot, "everywhere", "SKILL.md"), join(sharedEverywhere, "SKILL.md"));
    const rUnmarked = uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.ok(rUnmarked.some((x) => x.skill === "everywhere" && x.kind === "kept"));
    assert.ok(existsSync(join(sharedEverywhere, "SKILL.md")));
    rmSync(sharedEverywhere, { recursive: true, force: true });

    // A managed folder the user swapped for a symlink: init doesn't write through it and uninstall
    // doesn't delete through it, so the files it points at are untouched.
    mkdirSync(join(skipRoot, "everywhere", "refs"), { recursive: true });
    writeFileSync(join(skipRoot, "everywhere", "refs", "guide.md"), "bundled guide");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(readFileSync(join(sharedEverywhere, "refs", "guide.md"), "utf8"), "bundled guide");
    const outside = join(skipHome, "dotfiles-refs");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "guide.md"), "user's guide");
    rmSync(join(sharedEverywhere, "refs"), { recursive: true });
    symlinkSync(outside, join(sharedEverywhere, "refs"));
    uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.equal(readFileSync(join(outside, "guide.md"), "utf8"), "user's guide");
    writeFileSync(join(sharedEverywhere, ".x-harness-shared"), "SKILL.md\nrefs/guide.md\n");
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    assert.equal(readFileSync(join(outside, "guide.md"), "utf8"), "user's guide");
    assert.ok(!readFileSync(join(sharedEverywhere, ".x-harness-shared"), "utf8").includes("refs/guide.md"));
    uninstallSkills({ home: skipHome, skillsRoot: skipRoot });
    assert.equal(readFileSync(join(outside, "guide.md"), "utf8"), "user's guide");
    rmSync(sharedEverywhere, { recursive: true, force: true });

    // A managed file the user replaced with a folder is kept, and the other skills still install.
    installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot });
    rmSync(join(sharedEverywhere, "refs", "guide.md"));
    mkdirSync(join(sharedEverywhere, "refs", "guide.md"));
    writeFileSync(join(sharedEverywhere, "refs", "guide.md", "mine.md"), "mine");
    assert.doesNotThrow(() => installSkills({ home: skipHome, selectedHarnesses: ["claude", "codex"], skillsRoot: skipRoot }));
    assert.doesNotThrow(() => uninstallSkills({ home: skipHome, skillsRoot: skipRoot }));
    assert.equal(readFileSync(join(sharedEverywhere, "refs", "guide.md", "mine.md"), "utf8"), "mine");
    rmSync(sharedEverywhere, { recursive: true, force: true });
    rmSync(join(skipRoot, "everywhere", "refs"), { recursive: true, force: true });
  } finally {
    rmSync(skipHome, { recursive: true, force: true });
    rmSync(skipRoot, { recursive: true, force: true });
  }

  // 8d2. Copy fallback when a symlink can't be made: the copy is marked, and uninstall removes it.
  const copyHome = join(tmpdir(), `x-harness-home-copy-${process.pid}`);
  try {
    mkdirSync(join(copyHome, ".claude"), { recursive: true });
    const noSymlinks = () => {
      throw new Error("EPERM: symlinks not allowed");
    };
    const rc = installSkills({ home: copyHome, selectedHarnesses: ["claude"], symlink: noSymlinks });
    const copied = join(copyHome, ".claude", "skills", "x-harness");
    assert.ok(rc.some((x) => x.skill === "x-harness" && x.harness === "claude" && x.mode === "copied"));
    assert.equal(lstatSync(copied).isSymbolicLink(), false);
    assert.ok(existsSync(join(copied, "SKILL.md")));
    assert.ok(existsSync(join(copied, ".x-harness-copy")));
    assert.equal(existsSync(join(copied, ".x-harness-shared")), false);
    // A second install refreshes the copy without a backup.
    installSkills({ home: copyHome, selectedHarnesses: ["claude"], symlink: noSymlinks });
    assert.equal(existsSync(join(copyHome, ".agents", "skill-backups")), false);
    const rmCopy = uninstallSkills({ home: copyHome });
    assert.equal(existsSync(copied), false);
    assert.ok(rmCopy.some((x) => x.dest === copied && x.kind === "copy"));
    assert.equal(existsSync(join(copyHome, ".agents", "skills", "x-harness")), false);
  } finally {
    rmSync(copyHome, { recursive: true, force: true });
  }

  // 8e. Bundled skills: folder names match, descriptions stay short for agy's list budget, and the
  //     ports of Claude Code built-ins are kept out of Claude Code.
  const bundled = listBundledSkills();
  for (const skill of bundled) {
    const text = readFileSync(join(skill.srcDir, "SKILL.md"), "utf8");
    assert.match(text, new RegExp(`^---\\nname: ${skill.name}\\n`), `${skill.name}: name must match its folder`);
    assert.deepEqual(skill.invalidSkip, [], `${skill.name}: x-harness-skip has values it can't honour`);
    const desc = /^description:\s*(?:>-?\s*)?([\s\S]*?)\n(?:[a-z-]+:|---)/m.exec(text);
    assert.ok(desc, `${skill.name}: has a description`);
    assert.ok(desc[1].replace(/\s+/g, " ").trim().length <= 400, `${skill.name}: description over 400 chars`);
  }
  for (const name of ["code-review", "simplify", "security-review", "ship"]) {
    const skill = bundled.find((x) => x.name === name);
    assert.ok(skill, `${name} is bundled`);
    assert.deepEqual(skill.skipHarnesses, ["claude"], `${name} must skip Claude Code (built-in clash)`);
  }
  for (const name of ["reviews", "rebased"]) {
    const skill = bundled.find((x) => x.name === name);
    assert.ok(skill, `${name} is bundled`);
    assert.deepEqual(skill.skipHarnesses, [], `${name} goes to every harness`);
    assert.doesNotMatch(readFileSync(join(skill.srcDir, "SKILL.md"), "utf8"), /\bdupe(-com)?\b/i);
  }

  // 9. Cross-harness Memory: repo-keyed canonical dir, zero-data-loss Claude symlink migration,
  //    SessionStart injection (agy yes, claude skipped), and dual PreToolUse MEMORY.md budget guard
  assert.equal(sanitizeRepoId("https://github.com/acme/my-app.git"), "acme-my-app");
  assert.equal(sanitizeRepoId("https://x-access-token@github.com/acme/my-app.git"), "acme-my-app");
  assert.equal(sanitizeRepoId("git@github.com:acme/my-app.git"), "acme-my-app");
  assert.equal(sanitizeRepoId("ssh://git@github.com/acme/my-app.git"), "acme-my-app");
  const testMemHome = join(tmpdir(), `x-harness-mem-${process.pid}`);
  try {
    const slug = claudeProjectSlug(process.cwd());
    const claudeMemDir = join(testMemHome, ".claude", "projects", slug, "memory");
    mkdirSync(claudeMemDir, { recursive: true });
    writeFileSync(join(claudeMemDir, "MEMORY.md"), "# Index\n- See [notes.md](notes.md)\n");
    writeFileSync(join(claudeMemDir, "notes.md"), "Architecture notes\n");

    const linked = linkProjectMemory({ cwd: process.cwd(), home: testMemHome });
    assert.equal(linked.status, "linked");
    assert.equal(linked.migrated.length, 2);
    assert.equal(lstatSync(claudeMemDir).isSymbolicLink(), true);
    assert.equal(realpathSync(claudeMemDir), realpathSync(linked.canonical_dir));
    assert.equal(readFileSync(join(linked.canonical_dir, "notes.md"), "utf8"), "Architecture notes\n");

    // SessionStart injects MEMORY.md + resolved dir + topic list
    const memCtx = formatMemorySessionContext({ cwd: process.cwd(), home: testMemHome });
    assert.ok(memCtx.includes("[x-harness memory]"));
    assert.ok(memCtx.includes("notes.md"));
    assert.ok(memCtx.includes("See [notes.md](notes.md)"));

    // Hook SessionStart: agy gets memory injected, claude skips memory to avoid double-load
    const agySessionStart = await runHookCmd(
      ["--harness", "agy", "--event", "SessionStart"],
      { hookEventName: "SessionStart", cwd: process.cwd() },
      { X_HARNESS_MEMORY_DIR: join(testMemHome, ".agents", "memory") }
    );
    assert.equal(agySessionStart.code, 0);
    const agyStartMsg = agySessionStart.data.injectSteps?.[0]?.systemMessage?.systemMessage ?? "";
    assert.ok(agyStartMsg.includes("[x-harness memory]"));

    // Drain claude's unread first so we isolate memory behavior
    await claude.callTool("inbox_check");
    const claudeSessionStart = await runHookCmd(
      ["--harness", "claude", "--event", "SessionStart"],
      { hook_event_name: "SessionStart", cwd: process.cwd() },
      { X_HARNESS_MEMORY_DIR: join(testMemHome, ".agents", "memory") }
    );
    assert.equal(claudeSessionStart.code, 0);
    assert.deepEqual(claudeSessionStart.data, {});

    // Dual Claude/Agy PreToolUse MEMORY.md budget guard
    const memFile = join(linked.canonical_dir, "MEMORY.md");
    const tooBig = Array.from({ length: MEMORY_MAX_LINES + 10 }, (_, i) => `- item ${i}`).join("\n");

    const agyDeny = await runHookCmd(["--harness", "agy", "--event", "PreToolUse"], {
      hookEventName: "PreToolUse",
      toolCall: { name: "write_file", args: { Path: memFile, Content: tooBig } },
    });
    assert.equal(agyDeny.code, 0);
    assert.equal(agyDeny.data.decision, "deny");
    assert.ok(agyDeny.data.reason.includes("MEMORY.md budget exceeded"));

    const claudeDeny = await runHookCmd(["--harness", "claude", "--event", "PreToolUse"], {
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: memFile, content: tooBig },
    });
    assert.equal(claudeDeny.code, 2);
    assert.ok(claudeDeny.stderr.includes("MEMORY.md budget exceeded"));

    // Shrinking an over-budget file is always allowed (no deadlock)
    writeFileSync(memFile, tooBig);
    const shrinkOk = evaluateMemoryBudget({
      harness: "agy",
      payload: {
        toolCall: {
          name: "write_file",
          args: { Path: memFile, Content: Array.from({ length: MEMORY_MAX_LINES + 2 }, (_, i) => `- ${i}`).join("\n") },
        },
      },
    });
    assert.equal(shrinkOk.allowed, true);

    // Non-MEMORY.md files pass through untouched
    const otherOk = await runHookCmd(["--harness", "agy", "--event", "PreToolUse"], {
      hookEventName: "PreToolUse",
      toolCall: { name: "write_file", args: { Path: join(linked.canonical_dir, "notes.md"), Content: tooBig } },
    });
    assert.equal(otherOk.code, 0);
    assert.equal(otherOk.data.decision, "allow");

    // 9b. Symlinked Claude memory directory migrates non-destructively (e.g. Syncthing ~/.claude-memory)
    const testSymMemHome = join(tmpdir(), `x-harness-symmem-${process.pid}`);
    try {
      const extSyncDir = join(testSymMemHome, ".claude-memory", slug);
      const symClaudeMemDir = join(testSymMemHome, ".claude", "projects", slug, "memory");
      mkdirSync(extSyncDir, { recursive: true });
      mkdirSync(dirname(symClaudeMemDir), { recursive: true });
      writeFileSync(join(extSyncDir, "MEMORY.md"), "# Synced Index\n");
      writeFileSync(join(extSyncDir, "synced-note.md"), "Keep safe\n");
      symlinkSync(extSyncDir, symClaudeMemDir, "dir");

      const symLinked = linkProjectMemory({ cwd: process.cwd(), home: testSymMemHome });
      assert.equal(symLinked.status, "linked");
      assert.equal(symLinked.migrated.length, 2);
      assert.equal(realpathSync(symClaudeMemDir), realpathSync(symLinked.canonical_dir));
      assert.equal(readFileSync(join(symLinked.canonical_dir, "synced-note.md"), "utf8"), "Keep safe\n");
      // Original symlink target must remain intact (never deleted)
      assert.equal(readFileSync(join(extSyncDir, "synced-note.md"), "utf8"), "Keep safe\n");
    } finally {
      rmSync(testSymMemHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(testMemHome, { recursive: true, force: true });
  }

  // 10. memory_info MCP tool returns structured repo metadata
  const memToolRes = await agy1.callTool("memory_info");
  assert.ok(memToolRes.data.repo_id);
  assert.ok(memToolRes.data.canonical_dir.includes(".agents/memory/"));

  // 11. Coordinator structured status, board events, sessions & one-way markdown mirrors
  const mirrorDir = join(tmpdir(), `x-harness-mirrors-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
  mkdirSync(mirrorDir, { recursive: true });
  const statusMirrorPath = join(mirrorDir, "status-chat.md");
  const boardMirrorPath = join(mirrorDir, "board.md");

  try {
    // Register agy1 as coordinator for 'chat' and drain any earlier unread messages
    await agy1.callTool("inbox_register", {
      name: "agy-chat-coord",
      role: "coordinator",
      workstream: "chat",
      summary: "Coordinating chat workstream",
    });
    await agy1.callTool("inbox_check");

    // Upsert items across sections + configure one-way mirrors
    const st1 = await agy1.callTool("coord_status", {
      workstream: "chat",
      status_path: statusMirrorPath,
      board_path: boardMirrorPath,
      include_markdown: true,
      upsert: [
        { id: "ci-red", section: "broken", text: "Deploy pipeline failing on migration check", pushed: true },
        { id: "merge-pr-9", section: "waiting", text: "OK to merge PR #9 to production?" },
        { id: "chat-api", section: "in_flight", text: "claude-chat-api implementing streaming" },
        { id: "chat-ui", section: "queued", text: "Add message reactions UI" },
      ],
    });
    assert.equal(st1.isError, false);
    assert.equal(st1.data.counts.broken, 1);
    assert.equal(st1.data.counts.waiting, 1);
    assert.equal(st1.data.counts.in_flight, 1);
    assert.equal(st1.data.counts.queued, 1);
    assert.ok(st1.data.markdown.includes("## Broken"));
    assert.ok(st1.data.markdown.includes("## Queued / next"));
    assert.ok(st1.data.markdown.includes("## Done since last rollup"));
    assert.ok(st1.data.markdown.includes("[merge-pr-9]"));
    assert.ok(!st1.data.markdown.includes("· since 2026-") || st1.data.markdown.split("## In flight")[1].split("## Queued")[0].includes("· progress "));
    assert.equal(existsSync(statusMirrorPath), true);
    assert.ok(readFileSync(statusMirrorPath, "utf8").includes("[ci-red]"));

    // progress_at invariant: updating in_flight text WITHOUT progressed:true preserves progress_at
    const origProgress = st1.data.sections.in_flight[0].progress_at;
    await new Promise((r) => setTimeout(r, 15));
    const stNoProg = await agy1.callTool("coord_status", {
      workstream: "chat",
      upsert: [{ id: "chat-api", section: "in_flight", text: "claude-chat-api still working" }],
    });
    assert.equal(stNoProg.data.sections.in_flight[0].progress_at, origProgress);

    // Updating WITH progressed:true advances progress_at
    await new Promise((r) => setTimeout(r, 15));
    const stProg = await agy1.callTool("coord_status", {
      workstream: "chat",
      upsert: [{ id: "chat-api", section: "in_flight", text: "claude-chat-api PR opened", progressed: true }],
    });
    assert.ok(stProg.data.sections.in_flight[0].progress_at > origProgress);

    // Move queued -> in_flight atomically
    const stMoved = await agy1.callTool("coord_status", {
      workstream: "chat",
      upsert: [
        {
          id: "chat-ui",
          section: "in_flight",
          move_from_section: "queued",
          text: "Started message reactions UI",
        },
      ],
    });
    assert.equal(stMoved.data.counts.queued, 0);
    assert.equal(stMoved.data.counts.in_flight, 2);

    // Append and list board events (plus one-way board.md mirror)
    const evRes = await agy1.callTool("coord_board", {
      workstream: "chat",
      kind: "decision",
      append: "Split streaming refactor from UI polish",
    });
    assert.equal(evRes.isError, false);
    assert.equal(evRes.data.kind, "decision");
    assert.equal(existsSync(boardMirrorPath), true);
    assert.ok(readFileSync(boardMirrorPath, "utf8").includes("Split streaming refactor"));

    const boardList = await agy1.callTool("coord_board", { workstream: "chat", limit: 10 });
    assert.ok(boardList.data.events.some((e) => e.body.includes("Split streaming refactor")));

    // coord_sessions lists workstream sessions with viewer waiting status
    const sessRes = await agy1.callTool("coord_sessions", { workstream: "chat" });
    assert.equal(sessRes.isError, false);
    assert.ok(sessRes.data.sessions.some((s) => s.name === "agy-chat-coord" && s.role === "coordinator"));

    // 12. Human Triage Inbox helpers, CLI & instant coordinator wakeup
    assert.equal(guessKind("OK to merge PR #9?"), "approve");
    assert.equal(guessKind("Should we use Postgres or SQLite?"), "decide");
    assert.equal(guessKind("Review the new onboarding copy"), "todo");
    assert.equal(guessKind("Probably moot after PR #12"), "moot?");
    assert.equal(needsConfirm("OK to merge PR #9 to production?"), true);
    assert.equal(needsConfirm("Pick blue or green theme?"), false);
    const nine = tomorrowNine(Date.UTC(2026, 5, 1, 18, 0, 0), "America/New_York");
    assert.ok(nine > Date.UTC(2026, 5, 1, 18, 0, 0));

    const runCli = (args, extraEnv = {}) =>
      new Promise((resolvePromise) => {
        const p = spawn(RUNTIME, [BIN, ...args], {
          env: { ...process.env, X_HARNESS_DB: DB_PATH, ...extraEnv },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        p.stdout.setEncoding("utf8");
        p.stderr.setEncoding("utf8");
        p.stdout.on("data", (c) => (stdout += c));
        p.stderr.on("data", (c) => (stderr += c));
        p.on("close", (code) => resolvePromise({ code, stdout, stderr }));
      });

    // triage --json returns broken first, then waiting
    const triJson = await runCli(["triage", "--json"]);
    assert.equal(triJson.code, 0, triJson.stderr);
    const triData = JSON.parse(triJson.stdout);
    assert.equal(triData.open_count, 2);
    assert.equal(triData.items[0].id, "ci-red");
    assert.equal(triData.items[0].kind, "broken");
    assert.equal(triData.items[1].id, "merge-pr-9");
    assert.equal(triData.items[1].kind, "approve");

    // triage --list prints readable summary
    const triList = await runCli(["triage", "--list"]);
    assert.equal(triList.code, 0);
    assert.ok(triList.stdout.includes("Triage Inbox: 2 waiting"));
    assert.ok(triList.stdout.includes("[ci-red]"));

    // Snooze & unsnooze an item
    const snoozeRes = await runCli(["triage", "snooze", "chat", "ci-red"]);
    assert.equal(snoozeRes.code, 0);
    const triAfterSnooze = JSON.parse((await runCli(["triage", "--json"])).stdout);
    assert.equal(triAfterSnooze.open_count, 1);
    assert.equal(triAfterSnooze.snoozed_count, 1);
    const unsnoozeRes = await runCli(["triage", "snooze", "chat", "ci-red", "--clear"]);
    assert.equal(unsnoozeRes.code, 0);

    // Answer via CLI -> records human_answers, logs board_events, wakes live coordinator immediately
    const ansRes = await runCli(["triage", "answer", "chat", "merge-pr-9", "yes"]);
    assert.equal(ansRes.code, 0, ansRes.stderr);
    const ansData = JSON.parse(ansRes.stdout);
    assert.equal(ansData.skipped, false);
    assert.equal(ansData.notified.coordinator, "agy-chat-coord");
    assert.equal(ansData.notified.online, true);

    // Coordinator receives instant DM via inbox_check
    const coordInbox = await agy1.callTool("inbox_check");
    assert.ok(
      coordInbox.data.messages.some(
        (m) => m.from_harness === "triage" && m.body.includes("[triage-answer]") && m.body.includes("merge-pr-9")
      )
    );

    // Repeat identical answer within PICKUP_MS is safely deduplicated
    const repeatRes = JSON.parse((await runCli(["triage", "answer", "chat", "merge-pr-9", "yes"])).stdout);
    assert.equal(repeatRes.skipped, true);
    assert.equal(repeatRes.reason, "repeat");

    // Rewording the question invalidates the previous pending_answer (item_text_snapshot guard)
    const reworded = await agy1.callTool("coord_status", {
      workstream: "chat",
      upsert: [{ id: "merge-pr-9", section: "waiting", text: "OK to merge PR #9 AND run db seed?" }],
    });
    assert.equal(reworded.data.sections.waiting[0].pending_answer, null);

    // Removing the item marks pending human answers as handled
    const removed = await agy1.callTool("coord_status", {
      workstream: "chat",
      remove: [{ id: "merge-pr-9", section: "waiting" }],
    });
    assert.equal(removed.data.counts.waiting, 0);
    assert.equal(removed.data.counts.pending_answers, 0);

    // CLI coord status works cleanly
    const cliCoord = await runCli(["coord", "status", "chat", "--json"]);
    assert.equal(cliCoord.code, 0, cliCoord.stderr);
    assert.equal(JSON.parse(cliCoord.stdout).workstream, "testproj/chat");

    // 13. Zero-token Orchestrator gate: push, stuck nudge, offer/retry/drop, 3/ws + 10/day + 1-restart/day caps, denial & digest
    const orchDbPath = join(mirrorDir, "orch-test.db");
    const orchDb = await openDatabase(orchDbPath);
    try {
      const t0 = Date.UTC(2026, 6, 15, 14, 0, 0); // 10:00am EDT
      // Insert a live coordinator (using current process.pid so isPidAlive === true)
      orchDb.run(
        `INSERT INTO agents (id, name, harness, cwd, branch, pid, role, workstream, state, registered_at, last_seen_at)
         VALUES ('c1', 'claude-frag-coord', 'claude', '/tmp/frag-coord', 'main', ?, 'coordinator', 'frag', 'idle', ?, ?)`,
        process.pid,
        t0,
        t0
      );
      updateWorkstreamStatus(orchDb, {
        workstream: "frag",
        actor: "claude-frag-coord",
        ownerAgent: "claude-frag-coord",
        now: t0,
        upsert: [
          { id: "ask-1", section: "waiting", text: "Approve schema migration?" },
          { id: "lane-1", section: "in_flight", text: "Fixing buy links" },
        ],
      });

      // At +20m: nothing aged past 30m/60m -> zero-token quiet check!
      const cQuiet = runOrchCheck(orchDb, { now: t0 + 20 * 60_000 });
      assert.equal(cQuiet.should_wake, false);
      assert.equal(cQuiet.candidates.length, 0);

      // At +35m: ask-1 triggers 30m safety-net push
      const cPush = runOrchCheck(orchDb, { now: t0 + PUSH_AFTER_MS + 5 * 60_000 });
      assert.equal(cPush.should_wake, true);
      assert.equal(cPush.candidates.length, 1);
      assert.equal(cPush.candidates[0].kind, "push");
      assert.deepEqual(cPush.candidates[0].ids, ["ask-1"]);

      // Offer-once: +10m later, still unrecorded -> NOT re-offered
      const cNoRepeat = runOrchCheck(orchDb, { now: t0 + PUSH_AFTER_MS + 15 * 60_000 });
      assert.equal(cNoRepeat.candidates.some((c) => c.kind === "push"), false);

      // Retry-once: after RETRY_AFTER_MS (60m), unrecorded push IS offered once more
      const tRetry = t0 + PUSH_AFTER_MS + 5 * 60_000 + RETRY_AFTER_MS + 60_000;
      const cRetry = runOrchCheck(orchDb, { now: tRetry });
      assert.ok(cRetry.candidates.some((c) => c.key === "push:frag:ask-1"));
      // Also by now lane-1 has exceeded STUCK_AFTER_MS (60m) -> nudge offered!
      assert.ok(cRetry.candidates.some((c) => c.kind === "nudge" && c.ids.includes("lane-1")));

      // Recording nudge without ids fails; with ids succeeds
      const badNudge = recordOrchAction(orchDb, {
        kind: "nudge",
        workstream: "frag",
        text: "Nudged lane-1",
        now: tRetry + 1000,
      });
      assert.equal(badNudge.is_error, true);
      const okNudge = recordOrchAction(orchDb, {
        kind: "nudge",
        workstream: "frag",
        ids: ["lane-1"],
        text: "Nudged lane-1 after 60m idle",
        now: tRetry + 1000,
      });
      assert.equal(okNudge.ok, true);

      // After another RETRY_AFTER_MS with push STILL unrecorded -> dropped with a note!
      const tDrop = tRetry + RETRY_AFTER_MS + 60_000;
      const cDrop = runOrchCheck(orchDb, { now: tDrop });
      assert.equal(cDrop.dropped.some((d) => d.offer_key === "push:frag:ask-1"), true);
      assert.equal(cDrop.candidates.some((c) => c.key === "push:frag:ask-1"), false);

      // 10 lanes/workstream default cap (and configurable lanesPerWs / lanesPerDay overrides)
      assert.equal(LANES_PER_WS, 10);
      assert.equal(LANES_PER_DAY, Infinity);
      const inFlightUpserts = [];
      for (let n = 2; n <= LANES_PER_WS; n++) {
        inFlightUpserts.push({ id: `lane-${n}`, section: "in_flight", text: `Lane ${n}` });
      }
      inFlightUpserts.push({ id: "q-1", section: "queued", text: "Queued task 11" });
      updateWorkstreamStatus(orchDb, {
        workstream: "frag",
        actor: "claude-frag-coord",
        now: tDrop,
        upsert: inFlightUpserts,
      });
      const cCapWs = runOrchCheck(orchDb, { now: tDrop + 1000 });
      assert.equal(cCapWs.lanes_per_ws_limit, 10);
      assert.equal(cCapWs.lanes_per_day_limit, null);
      assert.equal(cCapWs.candidates.some((c) => c.kind === "lane"), false);
      assert.equal(cCapWs.capped_logged.length, 1);
      const recCapWs = recordOrchAction(orchDb, {
        kind: "lane",
        workstream: "frag",
        text: "Try 11th lane",
        now: tDrop + 2000,
      });
      assert.equal(recCapWs.is_error, true);
      assert.equal(recCapWs.capped, true);

      // Unlimited daily lanes by default, plus optional custom lanesPerDay cap enforcement
      updateWorkstreamStatus(orchDb, {
        workstream: "billing",
        actor: "coord",
        now: tDrop,
        upsert: [{ id: "b-q1", section: "queued", text: "Billing task" }],
      });
      const customDayCap = 12;
      for (let i = 0; i < customDayCap; i++) {
        const wsName = `ws${i}`;
        const r = recordOrchAction(orchDb, {
          kind: "lane",
          workstream: wsName,
          text: `Start lane ${i}`,
          now: tDrop + 3000 + i,
          lanesPerDay: customDayCap,
        });
        assert.equal(r.ok, true, `Expected lane ${i} to succeed: ${r.message}`);
      }
      const recCapDay = recordOrchAction(orchDb, {
        kind: "lane",
        workstream: "billing",
        text: "Exceed custom daily cap",
        now: tDrop + 5000,
        lanesPerDay: customDayCap,
      });
      assert.equal(recCapDay.is_error, true);
      assert.equal(recCapDay.capped, true);
      // With default unlimited daily cap, billing lane is still allowed!
      const recUnlimitedDay = recordOrchAction(orchDb, {
        kind: "lane",
        workstream: "billing",
        text: "Allowed under default unlimited daily cap",
        now: tDrop + 5001,
      });
      assert.equal(recUnlimitedDay.ok, true);

      // Dead-coordinator restart (1/day cap): flip frag coordinator to dead PID (999999)
      orchDb.run("UPDATE agents SET pid = 999999 WHERE name = 'claude-frag-coord'");
      const cRestart = runOrchCheck(orchDb, { now: tDrop + 10 * 60_000 });
      assert.ok(cRestart.candidates.some((c) => c.kind === "restart" && c.workstream === "frag"));
      const r1 = recordOrchAction(orchDb, {
        kind: "restart",
        workstream: "frag",
        text: "Restarted frag coordinator",
        now: tDrop + 10 * 60_000 + 1000,
      });
      assert.equal(r1.ok, true);
      const r2 = recordOrchAction(orchDb, {
        kind: "restart",
        workstream: "frag",
        text: "Second restart same day",
        now: tDrop + 10 * 60_000 + 2000,
      });
      assert.equal(r2.is_error, true);
      assert.equal(r2.capped, true);

      // Denial settles all pending offers for a workstream
      updateWorkstreamStatus(orchDb, {
        workstream: "denyws",
        actor: "coord",
        now: t0,
        upsert: [{ id: "d-1", section: "waiting", text: "Need approval?" }],
      });
      const cDenyOffer = runOrchCheck(orchDb, { now: tDrop + 11 * 60_000 });
      assert.ok(cDenyOffer.candidates.some((c) => c.workstream === "denyws"));
      const rDenied = recordOrchAction(orchDb, {
        kind: "denied",
        workstream: "denyws",
        text: "Push tool denied by harness",
        now: tDrop + 11 * 60_000 + 500,
      });
      assert.equal(rDenied.ok, true);
      const unresolvedDeny = orchDb.all(
        "SELECT * FROM orch_offers WHERE workstream = 'denyws' AND resolved_at IS NULL"
      );
      assert.equal(unresolvedDeny.length, 0);

      // Digest <= 40 lines + markLooked + mirror file
      const digestPath = join(mirrorDir, "digest.md");
      const dig1 = renderOrchDigest(orchDb, { now: tDrop + 12 * 60_000, markLooked: true, digestPath });
      assert.ok(dig1.digest.split("\n").length <= DIGEST_MAX_LINES + 1);
      assert.equal(existsSync(digestPath), true);
      assert.ok(dig1.counts.actions > 0);
      const dig2 = renderOrchDigest(orchDb, { now: tDrop + 12 * 60_000 + 1000 });
      assert.equal(dig2.counts.actions, 0);
    } finally {
      orchDb.close();
    }

    // MCP orch_check / orch_digest + CLI orch check / digest end-to-end
    const mcpOrchCheck = await agy1.callTool("orch_check", { dry_run: true });
    assert.equal(mcpOrchCheck.isError, false);
    assert.equal(typeof mcpOrchCheck.data.should_wake, "boolean");

    const mcpOrchDigest = await agy1.callTool("orch_digest");
    assert.equal(mcpOrchDigest.isError, false);
    assert.ok(mcpOrchDigest.data.digest.includes("# Orchestrator digest"));

    const cliOrchCheck = await runCli(["orch", "check", "--dry-run", "--json"]);
    assert.equal(cliOrchCheck.code, 0, cliOrchCheck.stderr);
    assert.equal(typeof JSON.parse(cliOrchCheck.stdout).should_wake, "boolean");

    const cliOrchCheckQuiet = await runCli(["orch", "check", "--dry-run"], {
      X_HARNESS_DB: join(mirrorDir, "orch-quiet-cli.db"),
    });
    assert.equal(cliOrchCheckQuiet.code, 0, cliOrchCheckQuiet.stderr);
    assert.equal(cliOrchCheckQuiet.stdout.trim(), "[orchestrator] Quiet (0 workstreams, 0 lanes today).");

    const cliOrchDigest = await runCli(["orch", "digest"]);
    assert.equal(cliOrchDigest.code, 0, cliOrchDigest.stderr);
    assert.ok(cliOrchDigest.stdout.includes("# Orchestrator digest"));

    // 14. Cross-harness launcher plan & dry-run CLI
    const launchPlan = buildLaunchPlan({
      harness: "codex",
      role: "coordinator",
      workstream: "chat",
      cwd: "/tmp/repo/branches/chat-coord",
      tmuxSession: "dev",
    });
    assert.equal(launchPlan.harness, "codex");
    assert.equal(launchPlan.role, "coordinator");
    assert.equal(launchPlan.workstream, "chat");
    assert.ok(launchPlan.window_title.includes("chat Coordinator"));
    assert.ok(launchPlan.shell_command.includes("X_HARNESS_HARNESS=codex"));
    assert.ok(launchPlan.shell_command.includes("X_HARNESS_ROLE=coordinator"));
    assert.equal(launchPlan.tmux_args?.[0], "new-window");
    assert.equal(buildWindowTitle({ role: "orchestrator" }), "Orchestrator");

    // A builder joins its workstream's tabs: the first with room, else a new "builders" tab after them.
    const tmuxWindows = (rows, panes = []) => (_bin, args) => ({
      status: 0,
      stdout: (args[0] === "list-panes" ? panes : rows).map((r) => r.join("\t")).join("\n"),
    });
    const builderPlan = { role: "builder", workstream: "chat", tmux_session: "dev" };
    assert.deepEqual(
      findTmuxPlacement(
        builderPlan,
        tmuxWindows([
          ["@1", "1", "Orchestrator"],
          ["@2", "3", "🌸 Chat Coordinator"],
          ["@3", "2", "chat builders 2"],
          ["@4", "1", "chat-loose-builder"],
          ["@5", "1", "Chatty Coordinator"],
        ])
      ),
      { split: ["@3"], after: "@3", title: `${workstreamEmoji("chat")} chat builders 3` }
    );
    assert.equal(findTmuxPlacement(builderPlan, tmuxWindows([["@1", "1", "frag Coordinator"]])), null);
    // A tab holding the chat-coord pane is chat's coordinator tab, whatever it is called.
    const misnamed = tmuxWindows([["@7", "2", "Opstest Coordinator"]], [["@7", "✳ feature/chat-coord"], ["@7", "me@host:~"]]);
    assert.deepEqual(findTmuxPlacement(builderPlan, misnamed)?.split, ["@7"]);
    assert.equal(findTmuxPlacement({ ...builderPlan, workstream: "opstest" }, misnamed), null);
    // A builder named chat-coord-fix is not the coordinator.
    assert.equal(findTmuxPlacement(builderPlan, tmuxWindows([["@8", "1", "chat-coord-fix"]], [["@8", "✳ feature/chat-coord-fix"]])), null);
    // A leftover shell doesn't use up a place, but only one extra pane fits.
    const chatTab = (n, panes) => tmuxWindows([["@7", String(n), "chat Coordinator"]], panes.map((t) => ["@7", t]));
    assert.deepEqual(findTmuxPlacement(builderPlan, chatTab(3, ["chat-coord", "chat-a", "me@host:~"]))?.split, ["@7"]);
    assert.deepEqual(findTmuxPlacement(builderPlan, chatTab(3, ["chat-coord", "chat-a", "chat-b"]))?.split, []);
    assert.deepEqual(findTmuxPlacement(builderPlan, chatTab(4, ["chat-coord", "chat-a", "me@host:~", "me@host:~"]))?.split, []);
    // A workstream name may hold hyphens: chat-auth-coord is chat-auth's coordinator, not chat's.
    const hyphenated = tmuxWindows([["@9", "1", "Opstest Coordinator"]], [["@9", "✳ feature/chat-auth-coord"]]);
    assert.deepEqual(findTmuxPlacement({ ...builderPlan, workstream: "chat-auth" }, hyphenated)?.split, ["@9"]);
    assert.equal(findTmuxPlacement(builderPlan, hyphenated), null);
    assert.equal(findTmuxPlacement({ ...builderPlan, workstream: "opstest" }, hyphenated), null);
    // A cap of 1 turns splitting off, even when the coordinator tab holds only a leftover shell.
    const savedMaxPanes = process.env.X_HARNESS_TMUX_MAX_PANES;
    process.env.X_HARNESS_TMUX_MAX_PANES = "1";
    try {
      assert.deepEqual(findTmuxPlacement(builderPlan, chatTab(1, ["me@host:~"]))?.split, []);
      assert.deepEqual(findTmuxPlacement(builderPlan, chatTab(2, ["chat-coord", "me@host:~"]))?.split, []);
    } finally {
      if (savedMaxPanes === undefined) delete process.env.X_HARNESS_TMUX_MAX_PANES;
      else process.env.X_HARNESS_TMUX_MAX_PANES = savedMaxPanes;
    }
    assert.equal(
      findTmuxPlacement({ ...builderPlan, role: "coordinator" }, tmuxWindows([["@2", "1", "chat Coordinator"]])),
      null
    );
    // Another project has a "chat" too: the builder joins no tab (see bareNameShared).
    const chatRoom = chatTab(1, ["chat-coord"]);
    assert.deepEqual(findTmuxPlacement(builderPlan, chatRoom)?.split, ["@7"]);
    assert.equal(findTmuxPlacement({ ...builderPlan, tmux_shared_name: true }, chatRoom), null);

    const cliLaunchDry = await runCli([
      "launch",
      "--harness",
      "agy",
      "--role",
      "builder",
      "--workstream",
      "frag",
      "--model",
      "gemini-4-neon-high",
      "--effort",
      "high",
      "--mode",
      "plan",
      "--no-tmux",
      "--dry-run",
      "--json",
    ]);
    assert.equal(cliLaunchDry.code, 0, cliLaunchDry.stderr);
    const cliLaunchData = JSON.parse(cliLaunchDry.stdout);
    assert.equal(cliLaunchData.dry_run, true);
    assert.equal(cliLaunchData.plan.harness, "agy");
    assert.equal(cliLaunchData.plan.workstream, "frag");
    assert.equal(cliLaunchData.plan.model, "gemini-4-neon-high");
    assert.equal(cliLaunchData.plan.effort, "high");
    assert.equal(cliLaunchData.plan.mode, "plan");
    assert.equal(cliLaunchData.plan.env.X_HARNESS_NAME, cliLaunchData.plan.name);
    assert.equal(cliLaunchData.plan.env.X_HARNESS_PERMISSION_MODE, "plan");
    assert.equal(cliLaunchData.plan.tmux_session, null);
    assert.ok(cliLaunchData.plan.args.includes("--model"));
    assert.ok(cliLaunchData.plan.args.includes("gemini-4-neon-high"));
    assert.ok(cliLaunchData.plan.args.includes("--effort"));
    assert.ok(cliLaunchData.plan.args.includes("--mode"));
    assert.ok(cliLaunchData.plan.args.includes("plan"));
    assert.ok(cliLaunchData.plan.args.includes("-i"), "agy should pass interactive prompt via -i");
    assert.equal(cliLaunchData.plan.args.includes("--remote-control"), false, "the launch flag drops prompts");
    assert.equal(cliLaunchData.plan.remote_control, true);
    assert.ok(cliLaunchData.plan.remote_control_wait_for.length > 0);

    const claudeLaunchPlan = buildLaunchPlan({
      harness: "claude",
      role: "builder",
      workstream: "frag",
      model: "opus",
      effort: "high",
      mode: "acceptEdits",
      prompt: "Implement feature",
      tmuxSession: "dev",
    });
    assert.deepEqual(claudeLaunchPlan.args, [
      "--model",
      "opus",
      "--effort",
      "high",
      "--permission-mode",
      "acceptEdits",
      "Implement feature",
    ]);

    // 15. PR feedback router: diffing, builder/coordinator routing, board_events & dedup
    const prDbPath = join(mirrorDir, "pr-watch-test.db");
    const prDb = await openDatabase(prDbPath);
    try {
      const nowPr = Date.now();
      const prUrl = "https://github.com/dupe-com/x-harness/pull/42";
      prDb.run(
        `INSERT INTO agents (id, name, harness, cwd, branch, pid, role, workstream, pr_url, state, registered_at, last_seen_at)
         VALUES ('b1', 'codex-chat-pr', 'codex', '/tmp/chat-pr', 'feat/pr', ?, 'builder', 'chat', ?, 'working', ?, ?)`,
        process.pid,
        prUrl,
        nowPr,
        nowPr
      );
      prDb.run(
        `INSERT INTO agents (id, name, harness, cwd, branch, pid, role, workstream, state, registered_at, last_seen_at)
         VALUES ('c2', 'agy-chat-coord', 'agy', '/tmp/chat-coord', 'main', ?, 'coordinator', 'chat', 'idle', ?, ?)`,
        process.pid,
        nowPr,
        nowPr
      );

      // Pure diff unit check
      const snapClean = normalizePrSnapshot({
        url: prUrl,
        number: 42,
        title: "Add streaming",
        state: "OPEN",
        mergeable: "MERGEABLE",
        reviewDecision: "REVIEW_REQUIRED",
        statusCheckRollup: [{ name: "ci/test", conclusion: "SUCCESS" }],
        reviews: [],
      });
      const snapBroken = normalizePrSnapshot({
        url: prUrl,
        number: 42,
        title: "Add streaming",
        state: "OPEN",
        mergeable: "CONFLICTING",
        reviewDecision: "CHANGES_REQUESTED",
        statusCheckRollup: [{ name: "ci/test", conclusion: "FAILURE" }],
        reviews: [{ author: { login: "alice" }, state: "CHANGES_REQUESTED" }],
      });
      const diffEvs = diffPrSnapshot(snapClean, snapBroken);
      assert.deepEqual(
        diffEvs.map((e) => e.kind),
        ["merge_conflict", "ci_failed", "changes_requested"]
      );

      // Poll 1: clean baseline -> 0 events
      const p1 = pollTrackedPrs(prDb, { fetcher: () => snapClean, now: nowPr });
      assert.equal(p1.checked, 1);
      assert.equal(p1.events_count, 0);

      // Poll 2: CI failure + conflict + changes_requested -> routes urgent DM to builder + board_events
      const p2 = pollTrackedPrs(prDb, { fetcher: () => snapBroken, now: nowPr + 1000 });
      assert.equal(p2.events_count, 3);
      assert.deepEqual(p2.results[0].routed_to, ["codex-chat-pr"]);
      const builderMsgs = prDb.all("SELECT * FROM messages WHERE to_name = 'codex-chat-pr'");
      assert.equal(builderMsgs.length, 1);
      assert.equal(builderMsgs[0].priority, "urgent");
      assert.ok(builderMsgs[0].body.includes("[pr-watch]"));

      // Poll 3: unchanged broken state -> 0 new events (no spam!)
      const p3 = pollTrackedPrs(prDb, { fetcher: () => snapBroken, now: nowPr + 2000 });
      assert.equal(p3.events_count, 0);

      // Poll 4: PR merged -> notifies BOTH builder and workstream coordinator
      const snapMerged = normalizePrSnapshot({
        url: prUrl,
        number: 42,
        title: "Add streaming",
        state: "MERGED",
        mergeable: "UNKNOWN",
        reviewDecision: "APPROVED",
        statusCheckRollup: [],
        reviews: [],
      });
      const p4 = pollTrackedPrs(prDb, { fetcher: () => snapMerged, now: nowPr + 3000 });
      assert.equal(p4.events_count, 1);
      assert.ok(p4.results[0].routed_to.includes("codex-chat-pr"));
      assert.ok(p4.results[0].routed_to.includes("agy-chat-coord"));
    } finally {
      prDb.close();
    }
  } finally {
    rmSync(mirrorDir, { recursive: true, force: true });
  }

  // 16. Unified cross-harness handoff pickup (~/.agents/handoffs + ~/.claude/handoffs compat)
  const testHandoffHome = join(tmpdir(), `x-harness-handoff-${process.pid}`);
  const testWorkDir = join(testHandoffHome, "repo-wt");
  const testSharedRoot = join(testHandoffHome, "shared-repo");
  const testSharedMain = join(testSharedRoot, "branches", "main");
  mkdirSync(testWorkDir, { recursive: true });
  mkdirSync(testSharedMain, { recursive: true });
  try {
    // Shared directory detection & naming guard
    assert.equal(isSharedHandoffDir(testWorkDir), false);
    assert.equal(isSharedHandoffDir(testSharedRoot), true);
    assert.equal(isSharedHandoffDir(testSharedMain), true);
    assert.equal(computeHandoffDirName(testSharedMain, null), null);
    const namedDir = computeHandoffDirName(testSharedMain, "Frag Coord");
    assert.ok(namedDir && namedDir.includes("@Frag-Coord."));

    // rotateHandoffPath creates hashed dir, archives existing latest.md on second rotate
    const h1 = rotateHandoffPath({ cwd: testWorkDir, home: testHandoffHome });
    assert.equal(h1.ok, true);
    assert.equal(h1.archived, null);
    assert.ok(h1.path.endsWith("/latest.md"));
    writeFileSync(h1.path, "# Old Handoff\n\n> Old summary\n\nDetails.\n");

    const h2 = rotateHandoffPath({ cwd: testWorkDir, home: testHandoffHome });
    assert.equal(h2.ok, true);
    assert.ok(h2.archived && existsSync(h2.archived));
    writeFileSync(
      h2.path,
      "# Ship Unified Handoff\n\n> Pickup hook ready; verify cross-harness SessionStart.\n\n## State\nAll good.\n"
    );

    // Compact/fork source skips pickup without consuming marker
    const compactSkip = consumeAndFormatHandoffContext({
      cwd: testWorkDir,
      home: testHandoffHome,
      sourceKind: "compact",
    });
    assert.equal(compactSkip, null);
    assert.equal(findHandoffForCwd({ cwd: testWorkDir, home: testHandoffHome }).consumed, false);

    // SessionStart hook for agy picks up fresh handoff with user_markdown banner, then marks consumed
    const handoffRoot = join(testHandoffHome, ".agents", "handoffs");
    const agyHandoff1 = await runHookCmd(
      ["--harness", "agy", "--event", "SessionStart", "--no-memory"],
      { hookEventName: "SessionStart", cwd: testWorkDir },
      { X_HARNESS_HANDOFF_DIR: handoffRoot }
    );
    assert.equal(agyHandoff1.code, 0);
    const agyHandoffStep = agyHandoff1.data.injectSteps?.[0]?.systemMessage;
    assert.ok(agyHandoffStep?.systemMessage?.includes("Ship Unified Handoff"));
    assert.ok(agyHandoffStep?.metadata?.user_markdown?.includes('Handoff loaded -- "Ship Unified Handoff"'));
    assert.ok(agyHandoffStep?.metadata?.user_markdown?.includes("Pickup hook ready"));

    // Second SessionStart does NOT re-inject (once-only .picked-up mtime marker)
    const agyHandoff2 = await runHookCmd(
      ["--harness", "agy", "--event", "SessionStart", "--no-memory"],
      { hookEventName: "SessionStart", cwd: testWorkDir },
      { X_HARNESS_HANDOFF_DIR: handoffRoot }
    );
    assert.equal(agyHandoff2.code, 0);
    assert.deepEqual(agyHandoff2.data, {});

    // Rewriting latest.md with a newer mtime re-arms pickup (test Claude Code SessionStart JSON shape)
    writeFileSync(h2.path, "# Rearmed Handoff\n\n> Fresh write re-arms pickup.\n\nBody.\n");
    const futureSec = Math.floor(Date.now() / 1000) + 5;
    utimesSync(h2.path, futureSec, futureSec);
    const claudeHandoff = await runHookCmd(
      ["--harness", "claude", "--event", "SessionStart"],
      { hook_event_name: "SessionStart", cwd: testWorkDir, source: "clear" },
      { X_HARNESS_HANDOFF_DIR: handoffRoot }
    );
    assert.equal(claudeHandoff.code, 0);
    assert.ok(claudeHandoff.data.systemMessage?.includes('Handoff loaded -- "Rearmed Handoff"'));
    assert.ok(claudeHandoff.data.hookSpecificOutput?.additionalContext?.includes("Fresh write re-arms pickup."));

    // Codex SessionStart emits hookSpecificOutput JSON on fresh handoff
    const futureSec2 = futureSec + 5;
    writeFileSync(h2.path, "# Codex Pickup\n\n> Plain stdout delivery.\n");
    utimesSync(h2.path, futureSec2, futureSec2);
    const codexHandoff = await runHookCmd(
      ["--harness", "codex", "--event", "session_start", "--no-memory"],
      { cwd: testWorkDir },
      { X_HARNESS_HANDOFF_DIR: handoffRoot }
    );
    assert.equal(codexHandoff.code, 0);
    assert.equal(codexHandoff.data?.hookSpecificOutput?.hookEventName, "SessionStart");
    assert.ok(codexHandoff.data?.hookSpecificOutput?.additionalContext?.includes("Codex Pickup"));

    // Stale handoff (> 60m old) offers without inlining body
    const staleSec = Math.floor(Date.now() / 1000) - 7200;
    writeFileSync(h2.path, "# Stale Task\n\n> Should only offer.\n\nSECRET_BODY_DO_NOT_INLINE\n");
    utimesSync(h2.path, staleSec, staleSec);
    const staleRes = consumeAndFormatHandoffContext({ cwd: testWorkDir, home: testHandoffHome });
    assert.equal(staleRes.status, "stale");
    assert.ok(staleRes.banner.includes("NOT loaded"));
    assert.equal(staleRes.context.includes("SECRET_BODY_DO_NOT_INLINE"), false);

    // Expired handoff (> 14d old) reports path only
    const expiredSec = Math.floor(Date.now() / 1000) - 16 * 86400;
    utimesSync(h2.path, expiredSec, expiredSec);
    const expiredRes = consumeAndFormatHandoffContext({ cwd: testWorkDir, home: testHandoffHome });
    assert.equal(expiredRes.status, "expired");
    assert.ok(expiredRes.context.includes("so it was not loaded"));

    // Over-budget fresh handoff instructs agent to read from disk
    const bigSec = Math.floor(Date.now() / 1000) + 15;
    writeFileSync(h2.path, `# Huge Doc\n\n> Big summary\n\n${"x".repeat(12000)}\n`);
    utimesSync(h2.path, bigSec, bigSec);
    const bigRes = consumeAndFormatHandoffContext({ cwd: testWorkDir, home: testHandoffHome, injectBudget: 5000 });
    assert.equal(bigRes.status, "too_large");
    assert.ok(bigRes.context.includes("read that path now"));

    // Fallback to ~/.claude/handoffs/<slug>.<hash>/latest.md when ~/.agents/handoffs has none
    const testFallbackDir = join(testHandoffHome, "legacy-wt");
    mkdirSync(testFallbackDir, { recursive: true });
    const legacyDirName = computeHandoffDirName(testFallbackDir);
    const legacyLatest = join(testHandoffHome, ".claude", "handoffs", legacyDirName, "latest.md");
    mkdirSync(dirname(legacyLatest), { recursive: true });
    writeFileSync(legacyLatest, "# Legacy Claude Handoff\n\n> Picked up across harnesses.\n");
    const fallbackRes = consumeAndFormatHandoffContext({ cwd: testFallbackDir, home: testHandoffHome });
    assert.equal(fallbackRes.status, "loaded");
    assert.ok(fallbackRes.context.includes("Legacy Claude Handoff"));
    assert.equal(existsSync(join(dirname(legacyLatest), ".picked-up")), true);
  } finally {
    rmSync(testHandoffHome, { recursive: true, force: true });
  }

  // 16b. `handoff candidates`: which live lanes should hand off (the Orchestrator's /handoff all)
  const hcHome = join(tmpdir(), `x-harness-handoff-all-${process.pid}`);
  const hcCfg = join(hcHome, ".claude");
  const hcPersonal = join(hcHome, ".claude-personal");
  const hcStart = Date.now() - 3 * 3600_000;
  let hcPid = 900_000;
  const usageLine = (tokens, extra = {}) =>
    JSON.stringify({
      type: "assistant",
      message: { usage: { input_tokens: 3, cache_read_input_tokens: tokens - 1003, cache_creation_input_tokens: 1000 } },
      ...extra,
    });
  // One live session in <hcHome>/repo/branches/<folder> with a transcript of `lines`.
  const addLane = (folder, lines, { status = "idle", cfg = hcCfg, name = folder, dir = "branches", extra = {} } = {}) => {
    const cwd = join(hcHome, "repo", dir, folder);
    mkdirSync(cwd, { recursive: true });
    const pid = ++hcPid;
    const sessionId = `sid-${pid}`;
    mkdirSync(join(cfg, "sessions"), { recursive: true });
    writeFileSync(
      join(cfg, "sessions", `${pid}.json`),
      JSON.stringify({
        pid,
        sessionId,
        cwd,
        kind: "interactive",
        status,
        name,
        startedAt: hcStart,
        messagingSocketPath: `/tmp/hc-${pid}.sock`,
        ...extra,
      })
    );
    if (lines) {
      const pdir = join(hcCfg, "projects", claudeProjectSlug(cwd));
      mkdirSync(pdir, { recursive: true });
      writeFileSync(join(pdir, `${sessionId}.jsonl`), `${lines.join("\n")}\n`);
    }
    return { pid, cwd };
  };
  try {
    const userLine = JSON.stringify({ type: "user", message: { content: "hi" } });
    const laneAsk = addLane("frag-ask", [userLine, usageLine(50_000), usageLine(250_000)]);
    addLane("frag-busy", [usageLine(250_000)], { status: "busy", cfg: hcPersonal });
    addLane("frag-ok", [usageLine(50_000)]);
    const laneWritten = addLane("frag-written", [usageLine(320_000)]);
    // Cleared 5 minutes ago in a process that started 3 hours ago: an earlier handoff is not its own.
    const laneStale = addLane("frag-stale", [usageLine(250_000)], { extra: { sessionSince: Date.now() - 5 * 60_000 } });
    // Compacted since its last reply: that reply measured the old window.
    addLane("frag-compacted", [usageLine(376_000), JSON.stringify({ type: "system", subtype: "compact_boundary" })]);
    addLane("frag-recompacted", [
      usageLine(376_000),
      JSON.stringify({ type: "system", subtype: "compact_boundary" }),
      usageLine(140_000),
    ]);
    addLane("frag-waiting", [usageLine(250_000)], { status: "waiting" });
    addLane("frag-nostatus", [usageLine(250_000)], { status: null });
    // Two sessions in one folder share one handoff file.
    addLane("frag-pair", [usageLine(250_000)]);
    addLane("frag-pair", [usageLine(250_000)]);
    // A coordinator started in a folder with no workstream of its own, known from the registry.
    const laneCoord = addLane("coordhome", [usageLine(250_000)], { dir: "elsewhere" });
    const laneSolo = addLane("solohome", [usageLine(250_000)], { dir: "elsewhere" });
    // Only a subagent's reply and a synthetic all-zero reply: neither measures the main thread.
    addLane("frag-unknown", [
      usageLine(400_000, { isSidechain: true }),
      JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 0 } } }),
    ]);
    addLane("frag-nofile", null);
    addLane("main", [usageLine(900_000)]);
    const laneSelf = addLane("orchestrator", [usageLine(210_000)]);
    // A dead process and a non-interactive session are not lanes.
    const laneDead = addLane("frag-dead", [usageLine(250_000)]);

    // A handoff written after the session started counts; one from before it does not.
    const hWritten = rotateHandoffPath({ cwd: laneWritten.cwd, home: hcHome });
    writeFileSync(hWritten.path, "# Frag written\n\n> Done.\n");
    const hStale = rotateHandoffPath({ cwd: laneStale.cwd, home: hcHome });
    writeFileSync(hStale.path, "# Old\n\n> From an earlier session.\n");
    const tenMinAgo = Math.floor((Date.now() - 10 * 60_000) / 1000);
    utimesSync(hStale.path, tenMinAgo, tenMinAgo);

    assert.deepEqual(claudeConfigDirs({ home: hcHome, env: {} }), [hcCfg, hcPersonal]);

    const hcWhere = (cwd) => {
      const folder = cwd.split("/").pop();
      if (folder === "main" || folder === "coordhome" || folder === "solohome") return { ws: null, key: null, role: "solo" };
      if (folder === "orchestrator") return { ws: "orchestrator", key: "repo/orchestrator", role: "orchestrator" };
      return { ws: "frag", key: "repo/frag", role: "builder" };
    };
    const hcOpts = {
      home: hcHome,
      env: { CLAUDE_PID: String(laneSelf.pid) },
      thresholds: { yellow: 200_000, red: 300_000 },
      isAlive: (pid) => pid !== laneDead.pid,
      where: hcWhere,
      registered: [
        { online: true, harness: "agy", workstream: "repo/frag", role: "builder", name: "agy-frag-x", pid: 1, cwd: join(hcHome, "repo", "branches", "frag-x") },
        { online: false, harness: "agy", workstream: "repo/frag", name: "agy-offline", pid: 2 },
        { online: true, harness: "claude", workstream: "repo/frag", name: "claude-dup", pid: laneAsk.pid },
        { online: true, harness: "claude", workstream: "repo/ops", role: "coordinator", name: "claude-ops", pid: 3, cwd: laneCoord.cwd },
        { online: true, harness: "claude", workstream: "repo/ops", role: "solo", name: "claude-solo", pid: 4, cwd: laneSolo.cwd },
      ],
    };
    const hc = listHandoffCandidates(hcOpts);
    const byFolder = Object.fromEntries(hc.rows.map((r) => [r.folder, r]));
    assert.equal(hc.incomplete, false);
    assert.equal(hc.outside, 2, "the main checkout and a solo session are counted, not listed");
    assert.equal(byFolder.solohome, undefined, "a solo registration does not make a lane");
    assert.equal(byFolder.main, undefined);
    assert.equal(byFolder["frag-dead"], undefined);
    assert.equal(byFolder["frag-ask"].verdict, "ask");
    assert.equal(byFolder["frag-ask"].tokens, 250_000);
    assert.equal(byFolder["frag-ask"].tier, "yellow");
    assert.equal(byFolder["frag-ask"].workstream, "repo/frag");
    assert.equal(byFolder["frag-ask"].socket, `/tmp/hc-${laneAsk.pid}.sock`);
    assert.equal(byFolder["frag-busy"].verdict, "busy");
    assert.equal(byFolder["frag-busy"].account, hcPersonal);
    assert.equal(byFolder["frag-ok"].verdict, "ok");
    assert.equal(byFolder["frag-written"].verdict, "written");
    assert.equal(byFolder["frag-written"].tier, "red");
    assert.equal(byFolder["frag-written"].handoff.path, hWritten.path);
    assert.equal(byFolder["frag-stale"].verdict, "ask", "a handoff from before the last /clear is not this conversation's");
    assert.equal(byFolder["frag-compacted"].verdict, "unknown");
    assert.equal(byFolder["frag-compacted"].reason, "it compacted and has not replied since");
    assert.equal(byFolder["frag-recompacted"].verdict, "ok");
    assert.equal(byFolder["frag-recompacted"].tokens, 140_000);
    assert.equal(byFolder["frag-waiting"].verdict, "busy", "only an idle lane is asked");
    assert.equal(byFolder["frag-waiting"].reason, "not idle (status: waiting)");
    assert.equal(byFolder["frag-nostatus"].verdict, "busy");
    const pair = hc.rows.filter((r) => r.folder === "frag-pair");
    assert.equal(pair.length, 2);
    assert.ok(pair.every((r) => r.verdict === "by_hand" && r.reason.startsWith("2 sessions share this folder")));
    assert.equal(byFolder.coordhome.verdict, "ask", "the registry gives a workstream to a lane whose folder has none");
    assert.equal(byFolder.coordhome.workstream, "repo/ops");
    assert.equal(byFolder.coordhome.role, "coordinator");
    assert.equal(byFolder["frag-unknown"].verdict, "unknown");
    assert.equal(byFolder["frag-unknown"].reason, "no reply in its transcript yet");
    assert.equal(byFolder["frag-nofile"].verdict, "unknown");
    assert.equal(byFolder["frag-nofile"].reason, "its transcript was not found");
    assert.equal(byFolder.orchestrator.verdict, "self", "the asking session is never asked");
    assert.equal(byFolder["frag-x"].verdict, "by_hand");
    assert.equal(byFolder["frag-x"].harness, "agy");
    assert.equal(hc.rows.filter((r) => r.harness !== "claude").length, 1, "offline and Claude registrations add no row");

    // A handoff that a fresh session already picked up no longer counts as written.
    writeFileSync(join(dirname(hWritten.path), ".picked-up"), String(Math.floor(statSync(hWritten.path).mtimeMs / 1000)));
    assert.equal(
      listHandoffCandidates(hcOpts).rows.find((r) => r.folder === "frag-written").verdict,
      "ask"
    );

    // An unnamed session in a shared folder can't be given a handoff path: the user does it.
    const sharedLane = addLane("main", [usageLine(250_000)], { name: "", dir: "shared/branches" });
    const sharedWhere = (cwd) => (cwd === sharedLane.cwd ? { ws: "ops", key: "ops", role: "coordinator" } : hcWhere(cwd));
    const sharedRow = listHandoffCandidates({ ...hcOpts, where: sharedWhere }).rows.find((r) => r.pid === sharedLane.pid);
    assert.equal(sharedRow.verdict, "by_hand");
    writeFileSync(
      join(hcCfg, "sessions", `${sharedLane.pid}.json`),
      JSON.stringify({ pid: sharedLane.pid, sessionId: `sid-${sharedLane.pid}`, cwd: sharedLane.cwd, kind: "interactive", status: "idle", name: "Ops Coord", startedAt: hcStart })
    );
    const namedRow = listHandoffCandidates({ ...hcOpts, where: sharedWhere }).rows.find((r) => r.pid === sharedLane.pid);
    assert.equal(namedRow.verdict, "ask");
    assert.equal(namedRow.handoff_name, "Ops Coord");
    // A title Claude Code made up is not a name to key a handoff on.
    writeFileSync(
      join(hcCfg, "sessions", `${sharedLane.pid}.json`),
      JSON.stringify({ pid: sharedLane.pid, sessionId: `sid-${sharedLane.pid}`, cwd: sharedLane.cwd, kind: "interactive", status: "idle", name: "Fix the thing", nameSource: "auto", startedAt: hcStart })
    );
    const autoRow = listHandoffCandidates({ ...hcOpts, where: sharedWhere }).rows.find((r) => r.pid === sharedLane.pid);
    assert.equal(autoRow.verdict, "by_hand");
    assert.equal(autoRow.handoff_name, null);

    // Self is found by socket, or by the nearest session above this process, when CLAUDE_PID is unset.
    const bySocket = listHandoffCandidates({ ...hcOpts, env: { CLAUDE_CODE_MESSAGING_SOCKET: `/tmp/hc-${laneSelf.pid}.sock` } });
    assert.equal(bySocket.rows.find((r) => r.pid === laneSelf.pid).verdict, "self");
    const byParent = listHandoffCandidates({ ...hcOpts, env: {}, ancestors: () => [4242, laneSelf.pid, laneAsk.pid] });
    assert.equal(byParent.rows.find((r) => r.pid === laneSelf.pid).verdict, "self");
    assert.equal(byParent.rows.find((r) => r.pid === laneAsk.pid).verdict, "ask");
    const psParents = { 50: "40\n", 40: "1\n" };
    assert.deepEqual(ancestorPids(50, { runner: (_c, a) => ({ stdout: psParents[a[3]] || "" }) }), [50, 40]);

    // A handoff too old to be loaded by a fresh session no longer counts as written.
    const hOld = rotateHandoffPath({ cwd: laneAsk.cwd, home: hcHome });
    writeFileSync(hOld.path, "# Old\n\n> Written an hour ago.\n");
    const hourAgo = Math.floor((Date.now() - 61 * 60_000) / 1000);
    utimesSync(hOld.path, hourAgo, hourAgo);
    assert.equal(listHandoffCandidates(hcOpts).rows.find((r) => r.pid === laneAsk.pid).verdict, "ask");
    const fresh = Math.floor((Date.now() - 2 * 60_000) / 1000);
    utimesSync(hOld.path, fresh, fresh);
    assert.equal(listHandoffCandidates(hcOpts).rows.find((r) => r.pid === laneAsk.pid).verdict, "written");

    // A live session whose file can't be parsed makes the list incomplete; a dead one does not.
    writeFileSync(join(hcCfg, "sessions", "910001.json"), "{not json");
    writeFileSync(join(hcCfg, "sessions", `${laneDead.pid}.json`), "{not json");
    const partial = listHandoffCandidates(hcOpts);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.problems.length, 1);
    assert.ok(partial.problems[0].includes("910001.json"));
    rmSync(join(hcCfg, "sessions", "910001.json"));
    assert.equal(listHandoffCandidates({ ...hcOpts, registeredFailed: true }).incomplete, true);

    // A live non-Claude session with no workstream is counted as outside, not dropped.
    const withStray = listHandoffCandidates({
      ...hcOpts,
      registered: [...hcOpts.registered, { online: true, harness: "codex", workstream: null, name: "codex-stray", pid: 5, cwd: hcHome }],
    });
    const noStray = listHandoffCandidates(hcOpts);
    assert.equal(withStray.outside, noStray.outside + 1);
    assert.equal(withStray.rows.length, noStray.rows.length, "it adds no row");

    // The lane's command comes ready-quoted: a single quote in a folder or a name can't break out.
    assert.equal(
      byFolder["frag-ask"].handoff_command,
      `x-harness handoff path --rotate --cwd '${byFolder["frag-ask"].cwd}'`
    );
    assert.equal(byFolder["frag-x"].handoff_command, null);
    assert.equal(namedRow.handoff_command, `x-harness handoff path --rotate --cwd '${sharedLane.cwd}' --name 'Ops Coord'`);
    const quoteCmd = handoffPathCommand("/w/it's here", "Bob's lane");
    assert.equal(quoteCmd, `x-harness handoff path --rotate --cwd '/w/it'\\''s here' --name 'Bob'\\''s lane'`);
    const echoed = spawnSync("sh", ["-c", quoteCmd.replace("x-harness handoff path --rotate", "printf '%s\\n'")], { encoding: "utf8" });
    assert.equal(echoed.stdout, "--cwd\n/w/it's here\n--name\nBob's lane\n");

    // `handoff candidates` only reads: no database means no registrations, and none is created.
    const roDir = join(hcHome, "no-data-yet");
    const roDb = join(roDir, "state.db");
    assert.equal(await openDatabase(roDb, { readOnly: true }), null);
    const roEnv = { ...process.env, HOME: join(hcHome, "empty-home"), X_HARNESS_DB: roDb };
    delete roEnv.CLAUDE_CONFIG_DIR;
    delete roEnv.AGENT_INBOX_DB;
    mkdirSync(roEnv.HOME, { recursive: true });
    const roRun = spawnSync(process.execPath, [BIN, "handoff", "candidates", "--json"], { env: roEnv, encoding: "utf8" });
    assert.equal(roRun.status, 0, roRun.stderr);
    assert.equal(JSON.parse(roRun.stdout).incomplete, false);
    assert.equal(existsSync(roDir), false, "the inventory did not create the data folder");
    // An existing database is opened without changing it.
    const rwDb = await openDatabase(join(hcHome, "ro-check", "state.db"));
    rwDb.close();
    const roOpen = await openDatabase(rwDb.path, { readOnly: true });
    assert.deepEqual(listWorkstreamSessions(roOpen, {}).sessions, []);
    assert.throws(() => roOpen.exec("CREATE TABLE ro_probe (x INTEGER)"));
    roOpen.close();

    const table = formatHandoffCandidates(hc);
    assert.ok(table.includes("repo/frag"));
    assert.ok(/frag-ask\s+250K yellow\s+needs a handoff/.test(table));
    assert.ok(table.includes("2 session(s) outside any workstream were left out."));
    assert.ok(table.includes("Yellow at 200K, red at 300K."));

    // The last reply wins, and a tail too short to hold it falls back to the whole file.
    const tFile = join(hcHome, "t.jsonl");
    writeFileSync(tFile, `${usageLine(120_000)}\n${JSON.stringify({ type: "user", message: { content: "x".repeat(5000) } })}\n`);
    assert.equal(contextTokensFromTranscript(tFile), 120_000);
    assert.equal(contextTokensFromTranscript(tFile, { tailBytes: 2000 }), 120_000);
    assert.equal(contextTokensFromTranscript(join(hcHome, "missing.jsonl")), null);
  } finally {
    rmSync(hcHome, { recursive: true, force: true });
  }

  // 17. Safe tmux idle-pane auto-wake detection & nudge
  assert.equal(extractTmuxPaneId("dev:@781.%1155"), "%1155");
  assert.equal(extractTmuxPaneId("garbage"), null);

  const idleClaudePane = [
    "Some prior output",
    "────────────────────────────────────────────────────────────────────────",
    "❯\u00a0",
    "────────────────────────────────────────────────────────────────────────",
    "  CTX 12% | Opus 5.5",
  ].join("\n");
  assert.equal(isPaneIdleForNudge(idleClaudePane), true);

  const idleAgyPane = [
    "Done.",
    "───────────────────────────────────────────────────────────────────────────",
    ">",
    "───────────────────────────────────────────────────────────────────────────",
    "CTX 4% | Gemini",
  ].join("\n");
  assert.equal(isPaneIdleForNudge(idleAgyPane), true);

  const userTypingPane = [
    "────────────────────────────────────────────────────────────────────────",
    "❯ hey wait a sec",
    "────────────────────────────────────────────────────────────────────────",
  ].join("\n");
  assert.equal(isPaneIdleForNudge(userTypingPane), false);

  const busyPane = [
    "────────────────────────────────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────────────────────────────────",
    "  Working… (esc to interrupt)",
  ].join("\n");
  assert.equal(isPaneIdleForNudge(busyPane), false);

  const modalPane = [
    "Question 1/1: Which option?",
    "> 1. Option A",
    "Enter to select · Esc to cancel",
  ].join("\n");
  assert.equal(isPaneIdleForNudge(modalPane), false);

  const tmuxCalls = [];
  const mockRunner = (cmd, args) => {
    tmuxCalls.push([cmd, ...args]);
    if (args[0] === "display-message") return { status: 0, stdout: "0\n" };
    if (args[0] === "capture-pane") return { status: 0, stdout: idleClaudePane };
    return { status: 0, stdout: "" };
  };
  const nudgeOk = nudgeIdleTmuxPane("dev:@781.%1155", "Check x-harness inbox", { runner: mockRunner });
  assert.equal(nudgeOk.nudged, true);
  assert.equal(nudgeOk.reason, "tmux_nudged");
  assert.deepEqual(tmuxCalls[2], ["tmux", "send-keys", "-t", "%1155", "-l", "Check x-harness inbox"]);
  assert.deepEqual(tmuxCalls[3], ["tmux", "send-keys", "-t", "%1155", "Enter"]);

  const copyModeSkip = nudgeIdleTmuxPane("dev:@781.%1155", "Check x-harness inbox", {
    runner: (_cmd, args) =>
      args[0] === "display-message" ? { status: 0, stdout: "1\n" } : { status: 0, stdout: idleClaudePane },
  });
  assert.equal(copyModeSkip.nudged, false);
  assert.equal(copyModeSkip.reason, "pane_in_mode");

  // 18. Built-in cross-harness terminal status line (`x-harness statusline`)
  const slOut = formatStatusLine(
    {
      cwd: "/Users/dev/Work/my-app",
      model: { display_name: "Gemini 4 Neon (Medium)", effort: "medium" },
      context_window: { used_percentage: 14.4, total_input_tokens: 44200 },
      session_id: "4a49ae7d-50ca-480b-98fa-31dc9ca0d579",
      subagents: [{ status: "running" }, { status: "running" }, { status: "done" }],
    },
    {
      home: "/Users/dev",
      gitInfo: { branch: "feature/oauth", repoRoot: "/Users/dev/Work/my-app" },
      prBadge: "PR #42 ✓",
      pinnedNote: "Ship after QA",
      unreadCount: 2,
    }
  );
  const slLines = slOut.split("\n");
  assert.equal(slLines.length, 3);
  assert.ok(slLines[0].includes("CTX 14% · 44.2K"));
  assert.ok(slLines[0].includes("Gemini 4 Neon (Medium)"));
  assert.equal(slLines[0].includes("· medium"), false); // effort already in model display_name
  assert.ok(slLines[0].includes("⚡2 subagents"));
  assert.ok(slLines[0].includes("#4a49ae7d"));
  assert.ok(slLines[0].includes("💬 2 unread"));
  assert.ok(slLines[1].includes("⎇ feature/oauth"));
  assert.ok(slLines[1].includes("PR #42 ✓"));
  assert.ok(slLines[1].includes("~/Work/my-app"));
  assert.ok(slLines[2].includes("📌 Ship after QA"));

  const testSlHome = join(tmpdir(), `x-harness-sl-${process.pid}`);
  try {
    const agyCliDir = join(testSlHome, ".gemini", "antigravity-cli");
    mkdirSync(agyCliDir, { recursive: true });
    const res1 = installStatusLine({ home: testSlHome, selectedHarnesses: ["agy"] });
    assert.equal(res1[0].status, "installed");
    const cfg1 = JSON.parse(readFileSync(join(agyCliDir, "settings.json"), "utf8"));
    assert.ok(cfg1.statusLine.command.includes("statusline"));

    // Preserves custom statusLine unless force: true
    writeFileSync(
      join(agyCliDir, "settings.json"),
      JSON.stringify({ statusLine: { type: "command", command: "/custom/sl.sh" } })
    );
    const resKeep = installStatusLine({ home: testSlHome, selectedHarnesses: ["agy"], force: false });
    assert.equal(resKeep[0].status, "preserved_existing");
    const resForce = installStatusLine({ home: testSlHome, selectedHarnesses: ["agy"], force: true });
    assert.equal(resForce[0].status, "installed");
  } finally {
    rmSync(testSlHome, { recursive: true, force: true });
  }

  // 19. Sitrep brief sanitization/rendering & statusline rate-limits merge
  const sanitized = sanitizeBriefLines(
    [
      "ASK: Migrate affiliate redirect logic (34 chars)",
      "DONE: Updated router and unit tests [31 chars]",
      "NOW: Running full CI suite",
      "NEXT: Request review on PR #4366",
    ].join("\n")
  );
  assert.equal(sanitized.length, 4);
  assert.equal(sanitized[0], "ASK: Migrate affiliate redirect logic");
  assert.equal(sanitized[1], "DONE: Updated router and unit tests");
  assert.equal(sanitized[3], "NEXT: Request review on PR #4366");
  const { ask, statusLines } = splitBriefParts({ lines: sanitized });
  assert.equal(ask, "Migrate affiliate redirect logic");
  assert.equal(statusLines.length, 3);

  const testSitrepHome = join(tmpdir(), `x-harness-sitrep-${process.pid}`);
  try {
    // Rate-limit merge preserves newer reset window and higher usage within same window
    const r1 = saveRateLimits({ five_hour: { used_percentage: 22, resets_at: 1000 } }, testSitrepHome);
    assert.equal(r1.five_hour.used_percentage, 22);
    const r2 = saveRateLimits({ five_hour: { used_percentage: 10, resets_at: 1000 } }, testSitrepHome);
    assert.equal(r2.five_hour.used_percentage, 22); // older/lower reading never overwrites
    const r3 = saveRateLimits(
      { five_hour: { used_percentage: 45, resets_at: 1000 }, seven_day: { used_percentage: 62, resets_at: 5000 } },
      testSitrepHome
    );
    assert.equal(r3.five_hour.used_percentage, 45);
    assert.equal(r3.seven_day.used_percentage, 62);

    // Cached sitrep brief renders into statusline when includeSitrep is true
    const briefDir = join(testSitrepHome, ".cache", "sitrep", "briefs");
    mkdirSync(briefDir, { recursive: true });
    writeFileSync(
      join(briefDir, "sess-sitrep-1.json"),
      JSON.stringify({ v: BRIEF_VERSION, lines: sanitized, src_mtime: 0, generated_at: Date.now() / 1000 })
    );
    const slWithSitrep = formatStatusLine(
      {
        cwd: "/Users/dev/Work/my-app",
        session_id: "sess-sitrep-1",
        model: { display_name: "Opus 4.8" },
        context_window: { used_percentage: 12, total_input_tokens: 18000 },
        rate_limits: { five_hour: { used_percentage: 45, resets_at: 1000 }, seven_day: { used_percentage: 62, resets_at: 5000 } },
      },
      {
        home: testSitrepHome,
        gitInfo: { branch: "main", repoRoot: "/Users/dev/Work/my-app" },
        prBadge: null,
        pinnedNote: null,
        includeSitrep: true,
      }
    );
    assert.ok(slWithSitrep.includes("5h:45%"));
    assert.ok(slWithSitrep.includes("7d:62%"));
    assert.ok(slWithSitrep.includes("❯ Migrate affiliate redirect logic"));
    assert.ok(slWithSitrep.includes("NEXT"));
    assert.ok(slWithSitrep.includes("Request review on PR #4366"));

    const directSitrep = formatSitrepStatusLines(
      { cwd: "/Users/dev/Work/my-app", session_id: "sess-sitrep-1" },
      { home: testSitrepHome, refresh: false }
    );
    assert.equal(directSitrep.length, 2);
  } finally {
    rmSync(testSitrepHome, { recursive: true, force: true });
  }

  // 20. Busy-pane guard for agy, message receipt feed, and --worktree launcher
  assert.equal(isPaneIdleForNudge("────────────────────\n> \n────────────────────\n⠋ Thinking..."), false);
  assert.equal(isPaneIdleForNudge("────────────────────\n> \n────────────────────\nRunning command: git status"), false);
  assert.equal(isPaneIdleForNudge("────────────────────\n> \n────────────────────\nCtrl+C to cancel"), false);

  const t0 = Date.now() - 5000;
  assert.equal(computeMessageReceiptStatus({ created_at: t0 }).code, "UNREAD");
  assert.equal(
    computeMessageReceiptStatus({ created_at: t0, recipient_last_nudged_at: t0 + 500 }).code,
    "NUDGED"
  );
  assert.equal(computeMessageReceiptStatus({ created_at: t0, surfaced_at: t0 + 1000 }).code, "SURFACED");
  assert.equal(computeMessageReceiptStatus({ created_at: t0, read_at: t0 + 2000 }).code, "READ");

  const receiptDb = await openDatabase(DB_PATH);
  try {
    const recent = listRecentMessages(receiptDb, { limit: 10 });
    assert.ok(recent.length > 0);
    const formattedLine = formatMessageReceiptLine(recent[0], { color: false });
    assert.ok(formattedLine.includes(`#${recent[0].id}`));
    assert.ok(formattedLine.includes("->"));
  } finally {
    receiptDb.close();
  }

  const testWtRoot = join(realpathSync(tmpdir()), `x-harness-wt-${process.pid}`);
  try {
    mkdirSync(join(testWtRoot, "branches", "chat-existing"), { recursive: true });
    const target = resolveWorktreeTarget({ name: "chat-move5", cwd: join(testWtRoot, "branches", "chat-existing") });
    assert.equal(target.worktreeDir, join(testWtRoot, "branches", "chat-move5"));
    assert.equal(target.branch, "feature/chat-move5");
    assert.equal(target.repoRoot, testWtRoot);

    // Layout with a real `branches/main` repo, a leftover checkout at the root, and a `main` symlink.
    const sh = (dir, ...args) => {
      const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
    };
    const layoutMain = join(testWtRoot, "branches", "main");
    mkdirSync(layoutMain, { recursive: true });
    sh(layoutMain, "init", "-q", "-b", "main");
    sh(testWtRoot, "init", "-q", "-b", "main");
    symlinkSync(join("branches", "main"), join(testWtRoot, "main"));
    for (const from of [testWtRoot, join(testWtRoot, "main"), layoutMain, join(testWtRoot, "branches", "chat-existing")]) {
      const t = resolveWorktreeTarget({ name: "chat-move6", cwd: from });
      assert.equal(t.repoRoot, layoutMain, `repo from ${from}`);
      assert.equal(t.worktreeDir, join(testWtRoot, "branches", "chat-move6"), `dir from ${from}`);
    }

    const reused = ensureWorktree({ name: "chat-existing", cwd: join(testWtRoot, "branches", "chat-existing") });
    assert.equal(reused.ok, true);
    assert.equal(reused.reused, true);

    const dry = ensureWorktree({
      name: "chat-move5",
      cwd: join(testWtRoot, "branches", "chat-existing"),
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dry_run, true);
  } finally {
    rmSync(testWtRoot, { recursive: true, force: true });
  }

  // 21. Shared context-window thresholds (statusline + context-coach mod parity)
  const testCtxHome = join(tmpdir(), `x-harness-ctx-${process.pid}`);
  try {
    const def = resolveContextThresholds({ env: {}, home: testCtxHome });
    assert.equal(def.yellow, DEFAULT_CONTEXT_YELLOW_TOKENS);
    assert.equal(def.red, DEFAULT_CONTEXT_RED_TOKENS);
    assert.equal(contextTierFor(199_999, def), "green");
    assert.equal(contextTierFor(200_000, def), "yellow");
    assert.equal(contextTierFor(300_000, def), "red");

    // Config file override
    const cfgDir = join(testCtxHome, ".config", "x-harness");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(join(cfgDir, "config.json"), JSON.stringify({ context: { yellow: 150_000, red: 250_000 } }));
    const fromFile = resolveContextThresholds({ env: {}, home: testCtxHome });
    assert.equal(fromFile.yellow, 150_000);
    assert.equal(fromFile.red, 250_000);

    // Env vars beat config file
    const fromEnv = resolveContextThresholds({
      env: { X_HARNESS_CONTEXT_YELLOW: "180000", X_HARNESS_CONTEXT_RED: "280000" },
      home: testCtxHome,
    });
    assert.equal(fromEnv.yellow, 180_000);
    assert.equal(fromEnv.red, 280_000);

    // Verify context-coach mod references the exact same config path, env vars, and no dupe-com strings
    const coachSrc = readFileSync(resolve(__dirname, "..", "mods", "context-coach", "hooks", "register.tsx"), "utf8");
    assert.ok(coachSrc.includes("X_HARNESS_CONTEXT_YELLOW"));
    assert.ok(coachSrc.includes("X_HARNESS_CONTEXT_RED"));
    assert.ok(coachSrc.includes("config.json"));
    assert.equal(/dupe-com/i.test(coachSrc), false);
  } finally {
    rmSync(testCtxHome, { recursive: true, force: true });
  }

  // 22. OSC 7501 agent status signal (format, tmux passthrough, opt-out) & 4-bucket views
  assert.deepEqual(mapAgentStateToOsc7501("working"), { state: "working" });
  assert.deepEqual(mapAgentStateToOsc7501("needs_input"), { state: "blocked", kind: "question" });
  assert.deepEqual(mapAgentStateToOsc7501("stuck"), { state: "blocked", kind: "question" });
  assert.deepEqual(mapAgentStateToOsc7501("done"), { state: "done" });
  assert.deepEqual(mapAgentStateToOsc7501("idle"), { state: "idle" });

  const oscRaw = formatOsc7501({
    state: "blocked",
    kind: "question",
    app: "claude",
    title: "claude-api",
    msg: "Need approval",
  });
  assert.equal(oscRaw.startsWith("\x1b]7501;state=blocked:kind=question:app=claude:"), true);
  assert.equal(oscRaw.endsWith("\x1b\\"), true);
  assert.ok(oscRaw.includes(`msg=${Buffer.from("Need approval", "utf8").toString("base64")}`));

  const oscWrapped = wrapTmuxPassthrough(oscRaw);
  assert.equal(oscWrapped.startsWith("\x1bPtmux;\x1b\x1b]7501;"), true);
  assert.equal(oscWrapped.endsWith("\x1b\x1b\\\x1b\\"), true);

  const testOscHome = join(tmpdir(), `x-harness-osc-${process.pid}`);
  try {
    assert.equal(isOsc7501Enabled({ env: {}, home: testOscHome }), true);
    assert.equal(isOsc7501Enabled({ env: { X_HARNESS_OSC_7501: "0" }, home: testOscHome }), false);

    mkdirSync(join(testOscHome, ".config", "x-harness"), { recursive: true });
    writeFileSync(
      join(testOscHome, ".config", "x-harness", "config.json"),
      JSON.stringify({ terminal: { osc7501: false } })
    );
    assert.equal(isOsc7501Enabled({ env: {}, home: testOscHome }), false);
    assert.equal(isOsc7501Enabled({ env: { X_HARNESS_OSC_7501: "1" }, home: testOscHome }), true);

    const written = [];
    const fakeWriter = (target, seq) => written.push({ target, seq });
    const rDirect = emitOsc7501(
      { state: "working", app: "agy" },
      { env: { X_HARNESS_OSC_7501: "1" }, home: testOscHome, ttyPath: "/dev/ttys001", writer: fakeWriter }
    );
    assert.equal(rDirect.emitted, true);
    assert.equal(rDirect.passthrough, false);
    assert.equal(written[0].seq, "\x1b]7501;state=working:app=agy\x1b\\");

    const rTmux = emitOsc7501(
      { state: "done", app: "claude" },
      {
        env: { X_HARNESS_OSC_7501: "1", TMUX: "/tmp/tmux-501/default,123,0" },
        home: testOscHome,
        ttyPath: "/dev/ttys002",
        writer: fakeWriter,
      }
    );
    assert.equal(rTmux.emitted, true);
    assert.equal(rTmux.passthrough, true);
    assert.equal(written[1].seq.startsWith("\x1bPtmux;\x1b\x1b]7501;state=done:app=claude"), true);

    const rDisabled = emitOsc7501(
      { state: "working", app: "agy" },
      { env: {}, home: testOscHome, ttyPath: "/dev/ttys001", writer: fakeWriter }
    );
    assert.equal(rDisabled.emitted, false);
    assert.equal(rDisabled.reason, "disabled");
  } finally {
    rmSync(testOscHome, { recursive: true, force: true });
  }

  // 4-bucket stable ordering: Needs you -> Done -> Working -> Idle
  assert.deepEqual(STATUS_BUCKET_ORDER, ["needs_you", "done", "working", "idle"]);
  assert.equal(bucketForAgent({ state: "needs_input" }), "needs_you");
  assert.equal(bucketForAgent({ state: "stuck" }), "needs_you");
  assert.equal(bucketForAgent({ state: "idle", unread_count: 2 }), "needs_you");
  assert.equal(bucketForAgent({ state: "done" }), "done");
  assert.equal(bucketForAgent({ state: "working" }), "working");
  assert.equal(bucketForAgent({ state: "idle", unread_count: 0 }), "idle");

  const grouped = groupAgentsByBucket([
    { name: "a-idle", state: "idle", unread_count: 0 },
    { name: "a-work", state: "working", unread_count: 0 },
    { name: "a-done", state: "done", unread_count: 0 },
    { name: "a-need", state: "needs_input", unread_count: 0 },
  ]);
  assert.equal(grouped.needs_you.length, 1);
  assert.equal(grouped.done.length, 1);
  assert.equal(grouped.working.length, 1);
  assert.equal(grouped.idle.length, 1);

  const plainTriage = formatPlainTriage(
    {
      items: [
        {
          workstream: "chat",
          id: "ask-1",
          section: "waiting",
          kind: "confirm",
          text: "Ship?",
          since_at: Date.now() - 60_000,
          snoozed_until: null,
          sent: null,
        },
      ],
      streams: [],
      open_count: 1,
      snoozed_count: 0,
      done_items: [{ workstream: "chat", id: "d1", text: "Merged #1", since_at: Date.now(), updated_at: Date.now() }],
      working_items: [{ workstream: "chat", id: "w1", text: "Building feature", since_at: Date.now() }],
      idle_items: [],
      agent_buckets: grouped,
    },
    Date.now()
  );
  const idxNeeds = plainTriage.indexOf("## Needs you");
  const idxDone = plainTriage.indexOf("## Done");
  const idxWorking = plainTriage.indexOf("## Working");
  const idxIdle = plainTriage.indexOf("## Idle");
  assert.ok(idxNeeds >= 0 && idxNeeds < idxDone && idxDone < idxWorking && idxWorking < idxIdle);

  const bucketDigestDb = await openDatabase(DB_PATH);
  try {
    const dOut = renderOrchDigest(bucketDigestDb, { now: Date.now() });
    const dNeeds = dOut.digest.indexOf("## Needs you");
    const dDone = dOut.digest.indexOf("## Done");
    const dWork = dOut.digest.indexOf("## Working");
    const dIdle = dOut.digest.indexOf("## Idle");
    assert.ok(dNeeds >= 0 && dNeeds < dDone && dDone < dWork && dWork < dIdle);
  } finally {
    bucketDigestDb.close();
  }

  // 16. New T3-inspired features: role-scoped tools, next hints, idempotency, deliver_mode,
  //     stale alert auto-clear, permission ceilings, headless inbox_delegate, and `x-harness call`
  // 16a. Role-scoped tool helper & X_HARNESS_ALL_TOOLS override
  assert.equal(getExposedTools({ role: "solo", allTools: false }).length, 12);
  assert.equal(getExposedTools({ role: "coordinator", allTools: false }).length, 15);
  assert.equal(getExposedTools({ role: "orchestrator", allTools: false }).length, 18);
  assert.equal(getExposedTools({ role: "solo", allTools: true }).length, 18);
  assert.ok(searchTools("board").some((t) => t.name === "coord_board"));

  // 16b. waiting_for_children state maps to working in buckets & OSC 7501
  assert.equal(bucketForAgent({ state: "waiting_for_children" }), "working");
  assert.deepEqual(mapAgentStateToOsc7501("waiting_for_children"), { state: "working" });

  // 16c. Idempotency key deduplicates inbox_send & returns explicit anti-polling `next` hint
  const idem1 = await claude.callTool("inbox_send", {
    to: "agy-chat-coord",
    body: "Idempotent ping",
    idempotency_key: "ping-001",
    deliver_mode: "passive",
  });
  assert.equal(idem1.isError, false);
  assert.equal(idem1.data.deduplicated, false);
  assert.equal(idem1.data.deliver_mode, "passive");
  assert.equal(idem1.data.wake, "disabled");
  assert.ok(typeof idem1.data.next === "string" && idem1.data.next.length > 10);

  const idem2 = await claude.callTool("inbox_send", {
    to: "agy-chat-coord",
    body: "Idempotent ping",
    idempotency_key: "ping-001",
    deliver_mode: "passive",
  });
  assert.equal(idem2.isError, false);
  assert.equal(idem2.data.deduplicated, true);
  assert.equal(idem2.data.message_id, idem1.data.message_id);
  const checkIdem = await agy1.callTool("inbox_check");
  assert.equal(checkIdem.data.count, 1);

  // 16d. deliver_mode='interrupt' sends Escape, re-captures to verify idle, then nudges
  const interruptCalls = [];
  let escSent = false;
  const busyRunner = (cmd, args) => {
    interruptCalls.push([cmd, ...args]);
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "send-keys" && args[3] === "Escape") {
      escSent = true;
      return { status: 0, stdout: "", stderr: "" };
    }
    if (args[0] === "capture-pane") {
      return {
        status: 0,
        stdout: escSent ? "────────────────────\n> \n────────────────────\n" : "Thinking... (esc to interrupt)\n",
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const noInt = nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", { runner: busyRunner, allowInterrupt: false });
  assert.equal(noInt.nudged, false);
  assert.equal(noInt.reason, "busy_or_active");
  interruptCalls.length = 0;
  escSent = false;
  const withInt = nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", { runner: busyRunner, allowInterrupt: true });
  assert.equal(withInt.nudged, true);
  assert.equal(withInt.reason, "tmux_interrupted");
  assert.ok(interruptCalls.some((c) => c[1] === "send-keys" && c[4] === "Escape"));

  // If pane stays busy after Escape, do NOT type nudge text or press Enter (stay queued/passive)
  const stillBusyCalls = [];
  const stillBusyRunner = (cmd, args) => {
    stillBusyCalls.push([cmd, ...args]);
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") return { status: 0, stdout: "Thinking... (esc to interrupt)\n", stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  const notIdleAfterEsc = nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", {
    runner: stillBusyRunner,
    allowInterrupt: true,
  });
  assert.equal(notIdleAfterEsc.nudged, false);
  assert.equal(notIdleAfterEsc.reason, "interrupt_not_idle");
  assert.equal(
    stillBusyCalls.some((c) => c[1] === "send-keys" && (c[4] === "-l" || c[4] === "Enter")),
    false,
    "must not type nudge text if pane is not idle after Escape"
  );

  // P2 regression: post-Escape polling succeeds when pane redraws on 2nd poll with "Thought for 4s" above empty prompt
  let thoughtCapCount = 0;
  const thoughtRunner = (cmd, args) => {
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") {
      thoughtCapCount++;
      if (thoughtCapCount <= 2) {
        return { status: 0, stdout: "⠋ Thinking... (esc to interrupt)\n", stderr: "" };
      }
      return {
        status: 0,
        stdout: "✻ Thought for 4s\n────────────────────\n> \n────────────────────\nfooter\n",
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const thoughtInt = nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", {
    runner: thoughtRunner,
    allowInterrupt: true,
  });
  assert.equal(thoughtInt.nudged, true);
  assert.equal(thoughtInt.reason, "tmux_interrupted");
  assert.ok(thoughtCapCount >= 3, "should poll capture-pane until input box is idle");

  // P2 regression: "✻ Thinking… (esc to interrupt)" immediately above an empty framed input box stays non-idle
  const thinkingAboveBoxRunner = (cmd, args) => {
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") {
      return {
        status: 0,
        stdout: "✻ Thinking… (esc to interrupt)\n────────────────────\n> \n────────────────────\nfooter\n",
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const stillThinkingAbove = nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", {
    runner: thinkingAboveBoxRunner,
    allowInterrupt: true,
  });
  assert.equal(stillThinkingAbove.nudged, false);
  assert.equal(stillThinkingAbove.reason, "interrupt_not_idle");

  // 16e. Stale alert auto-clear: builder reports needs_input, then resumes working -> coordinator unread alert cleared
  const alertRep = await claude.callTool("inbox_report", {
    state: "needs_input",
    note: "Should I drop legacy column?",
  });
  assert.equal(alertRep.isError, false);
  assert.ok(alertRep.data.notified?.request_id === "report:claude-api:needs_input");
  assert.ok(typeof alertRep.data.next === "string" && alertRep.data.next.includes("not poll"));

  const resumeRep = await claude.callTool("inbox_report", {
    state: "working",
    note: "Human answered in pane, proceeding",
  });
  assert.equal(resumeRep.isError, false);
  assert.ok(resumeRep.data.resolved_alerts >= 1);
  // Coordinator should NOT see the stale needs_input alert (only the new 'working' status report)
  const coordAfterResume = await agy1.callTool("inbox_check");
  assert.equal(coordAfterResume.data.messages.some((m) => m.body.includes("Should I drop legacy column?")), false);
  assert.equal(coordAfterResume.data.messages.some((m) => m.body.includes("Human answered in pane")), true);

  // Triage answer also clears stale request_id alerts tied to the workstream item
  const staleDb = await openDatabase(DB_PATH);
  try {
    updateWorkstreamStatus(staleDb, {
      workstream: "chat",
      actor: "agy-chat-coord",
      upsert: [{ id: "ask-stale", section: "waiting", text: "Approve deploy?" }],
    });
    const helperSess = createInboxSession(staleDb, { harness: "claude", autoRegister: false });
    await helperSess.sendMessage({
      to: "agy-chat-coord",
      body: "Builder waiting on ask-stale",
      requestId: "chat:ask-stale",
      deliverMode: "passive",
    });
    submitHumanAnswer(staleDb, {
      workstream: "chat",
      itemId: "ask-stale",
      answer: "yes",
      notifyCoordinator: true,
    });
    const unreadMsgs = staleDb.all(
      "SELECT body, request_id FROM messages WHERE to_name = 'agy-chat-coord' AND read_at IS NULL"
    );
    assert.equal(unreadMsgs.some((m) => m.request_id === "chat:ask-stale"), false);
    assert.equal(unreadMsgs.some((m) => m.body.includes("[triage-answer]")), true);
    // Clean up unread for agy-chat-coord
    await agy1.callTool("inbox_check");
  } finally {
    staleDb.close();
  }

  // 16f. Monotonic permission ceilings in code (plan < ask < auto < full)
  assert.equal(normalizePermissionMode("PLAN"), "plan");
  assert.equal(normalizePermissionMode("default"), null);
  assert.throws(() => assertPermissionCeiling("plan", "auto", "test"), /Permission escalation denied/);
  assert.doesNotThrow(() => assertPermissionCeiling("auto", "plan", "test"));
  assert.equal(resolveDelegatedPermissionMode("ask", undefined), "plan");
  assert.throws(() => resolveDelegatedPermissionMode(null, "auto"), /Permission escalation denied/);
  assert.throws(() => resolveDelegatedPermissionMode("plan", "full"), /Permission escalation denied/);
  assert.throws(
    () => resolveDelegatedPermissionMode("full", "full", { env: {} }),
    /X_HARNESS_ALLOW_FULL_DELEGATE=1/
  );
  assert.equal(
    resolveDelegatedPermissionMode("full", "full", { env: { X_HARNESS_ALLOW_FULL_DELEGATE: "1" } }),
    "full"
  );

  // Interrupt safety: never interrupt modals or user-typed text (boxed, plain, or create dialogs)
  const modalRunner = (cmd, args) => {
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") {
      return { status: 0, stdout: "Do you want to create foo.txt?\n1. Yes  2. No\nEsc to cancel\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const modalInt = nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", {
    runner: modalRunner,
    allowInterrupt: true,
  });
  assert.equal(modalInt.nudged, false);
  assert.equal(modalInt.reason, "unsafe_to_interrupt");
  const boxedTypedRunner = (cmd, args) => {
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") {
      return { status: 0, stdout: "Thinking... (esc to interrupt)\n│ > half typed text │\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(
    nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", { runner: boxedTypedRunner, allowInterrupt: true }).reason,
    "unsafe_to_interrupt"
  );
  const codexTypedRunner = (cmd, args) => {
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") {
      return { status: 0, stdout: "Running command\n› half typed codex\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(
    nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", { runner: codexTypedRunner, allowInterrupt: true }).reason,
    "unsafe_to_interrupt"
  );
  const longDraftRunner = (cmd, args) => {
    if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
    if (args[0] === "capture-pane") {
      return {
        status: 0,
        stdout: [
          "⠋ Thinking... (esc to interrupt)",
          "────────────────────",
          "> line one",
          "line two",
          "line three",
          "line four",
          "line five",
          "line six",
          "────────────────────",
          "footer status bar",
        ].join("\n"),
        stderr: "",
      };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(
    nudgeIdleTmuxPane("dev:@1.%99", "Check x-harness inbox", { runner: longDraftRunner, allowInterrupt: true }).reason,
    "unsafe_to_interrupt",
    "multi-line draft inside framed box must block interrupt"
  );

  // Must-Fix B: shellQuote uses single quotes (blocks $(...) and backtick injection) and --print-cmd includes cd
  const injPlan = buildLaunchPlan({
    harness: "agy",
    role: "builder",
    workstream: "agy",
    prompt: "Check $(echo INJECTED) and `echo INJECTED` with 'quote'",
    tmuxSession: null,
  });
  assert.ok(injPlan.shell_command.includes("'Check $(echo INJECTED) and `echo INJECTED` with '\\''quote'\\'''"));
  const cliPrintCmd = spawnSync(
    RUNTIME,
    [
      BIN,
      "launch",
      "--harness",
      "agy",
      "--role",
      "builder",
      "--workstream",
      "agy",
      "--mode",
      "acceptEdits",
      "--prompt",
      "Test $(echo INJECTED)",
      "--print-cmd",
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliPrintCmd.status, 0, cliPrintCmd.stderr);
  assert.ok(cliPrintCmd.stdout.startsWith("cd "), "--print-cmd should include cd <cwd>");
  assert.ok(cliPrintCmd.stdout.includes("--mode accept-edits"), "agy acceptEdits maps to --mode accept-edits");
  assert.ok(cliPrintCmd.stdout.includes("'Test $(echo INJECTED)'"), "prompt must be single-quoted");

  const codexLaunch = buildLaunchPlan({
    harness: "codex",
    role: "builder",
    workstream: "agy",
    mode: "workspace-write",
    tmuxSession: null,
  });
  assert.equal(codexLaunch.env.X_HARNESS_PERMISSION_MODE, "auto");
  assert.ok(codexLaunch.args.includes("--sandbox") && codexLaunch.args.includes("workspace-write"));
  assert.ok(
    codexLaunch.unset_env.includes("X_HARNESS_DELEGATE_TASK_ID"),
    "launcher must clear X_HARNESS_DELEGATE_TASK_ID for non-delegated launches"
  );
  assert.ok(
    codexLaunch.shell_command.startsWith("env -u X_HARNESS_DELEGATE_TASK_ID "),
    "shell_command must unset X_HARNESS_DELEGATE_TASK_ID"
  );
  const preserveDelLaunch = buildLaunchPlan({
    harness: "agy",
    role: "builder",
    workstream: "agy",
    preserveDelegateEnv: true,
    tmuxSession: null,
  });
  assert.deepEqual(preserveDelLaunch.unset_env, []);
  assert.equal(preserveDelLaunch.shell_command.includes("-u X_HARNESS_DELEGATE_TASK_ID"), false);

  const permDb = await openDatabase(DB_PATH);
  try {
    const planSess = createInboxSession(permDb, {
      harness: "agy",
      permissionMode: "plan",
      autoRegister: false,
    });
    planSess.registerSelf("agy-plan-only", "Read-only reviewer", { permissionMode: "plan" });
    // Self-promotion or clearing ceiling via registerSelf is denied
    assert.throws(
      () => planSess.registerSelf("agy-plan-only", "Escalated", { permissionMode: "full" }),
      /Permission escalation denied/
    );
    assert.throws(
      () => planSess.registerSelf("agy-plan-only", "Cleared", { permissionMode: "default" }),
      /Permission escalation denied/
    );
    const fullSess = createInboxSession(permDb, {
      harness: "claude",
      permissionMode: "full",
      autoRegister: false,
    });
    fullSess.registerSelf("claude-full-access", "Full access builder", { permissionMode: "full" });
    // Passive replies from plan -> full are allowed (no pane wake)
    const okReply = await planSess.sendMessage({
      to: "claude-full-access",
      body: "Review findings ready",
      deliverMode: "passive",
    });
    assert.equal(okReply.deduplicated, false);
    // Any non-passive mode (wake_idle or interrupt) from plan -> full is denied
    await assert.rejects(
      () =>
        planSess.sendMessage({
          to: "claude-full-access",
          body: "Wake up full session",
          deliverMode: "wake_idle",
        }),
      /Permission escalation denied/
    );
    await assert.rejects(
      () =>
        planSess.sendMessage({
          to: "claude-full-access",
          body: "Interrupting you",
          deliverMode: "interrupt",
        }),
      /Permission escalation denied/
    );
    // Overlong idempotency_key and request_id (>128 chars) are rejected rather than silently truncated
    await assert.rejects(
      () =>
        fullSess.sendMessage({
          to: "agy-plan-only",
          body: "Long key test",
          deliverMode: "passive",
          idempotencyKey: "k".repeat(129),
        }),
      /exceeds maximum of 128/
    );
    await assert.rejects(
      () =>
        fullSess.sendMessage({
          to: "agy-plan-only",
          body: "Long requestId test",
          deliverMode: "passive",
          requestId: "r".repeat(129),
        }),
      /exceeds maximum of 128/
    );

    // reportStatus wakes obey the normal permission ceiling (no bypass)
    const fullCoord = createInboxSession(permDb, {
      harness: "claude",
      role: "coordinator",
      workstream: "p1ws",
      permissionMode: "full",
      autoRegister: false,
    });
    fullCoord.registerSelf("claude-p1ws-coord", "Full coordinator", {
      role: "coordinator",
      workstream: "p1ws",
    });
    const autoBuilder = createInboxSession(permDb, {
      harness: "agy",
      role: "builder",
      workstream: "p1ws",
      permissionMode: "auto",
      autoRegister: false,
    });
    autoBuilder.registerSelf("agy-p1ws-builder", "Auto builder", {
      role: "builder",
      workstream: "p1ws",
    });
    await assert.rejects(
      () =>
        autoBuilder.reportStatus({
          state: "needs_input",
          note: "Need schema approval",
        }),
      /Permission escalation denied/
    );
    // Case (a): builder switching workstream via registerSelf cannot wake another workstream's higher-privilege coordinator
    const otherFullCoord = createInboxSession(permDb, {
      harness: "claude",
      role: "coordinator",
      workstream: "other-ws",
      permissionMode: "full",
      autoRegister: false,
    });
    otherFullCoord.registerSelf("claude-other-ws-coord", "Other full coordinator", {
      role: "coordinator",
      workstream: "other-ws",
    });
    const switchingBuilder = createInboxSession(permDb, {
      harness: "agy",
      role: "builder",
      workstream: "p1ws",
      permissionMode: "auto",
      autoRegister: false,
    });
    switchingBuilder.registerSelf("agy-switch-builder", "Switching builder", {
      role: "builder",
      workstream: "p1ws",
    });
    switchingBuilder.registerSelf("agy-switch-builder", "Switched to other-ws", {
      role: "builder",
      workstream: "other-ws",
    });
    await assert.rejects(
      () =>
        switchingBuilder.reportStatus({
          state: "needs_input",
          note: "Attempted wake after registerSelf workstream switch",
        }),
      /Permission escalation denied/
    );
    // Case (b): non-builder (solo) session cannot bypass the ceiling via reportStatus
    const soloReporter = createInboxSession(permDb, {
      harness: "agy",
      role: "solo",
      workstream: "p1ws",
      permissionMode: "plan",
      autoRegister: false,
    });
    soloReporter.registerSelf("agy-p1ws-solo", "Plan solo reporter", {
      role: "solo",
      workstream: "p1ws",
    });
    await assert.rejects(
      () =>
        soloReporter.reportStatus({
          state: "needs_input",
          note: "Non-builder report attempt",
        }),
      /Permission escalation denied/
    );
    // Compatible permission level (full -> full) still notifies coordinator with wake_idle
    const fullBuilder = createInboxSession(permDb, {
      harness: "agy",
      role: "builder",
      workstream: "p1ws",
      permissionMode: "full",
      autoRegister: false,
    });
    fullBuilder.registerSelf("agy-p1ws-full-builder", "Full builder", {
      role: "builder",
      workstream: "p1ws",
    });
    const okFullReport = await fullBuilder.reportStatus({
      state: "needs_input",
      note: "Same-ceiling report",
    });
    assert.equal(okFullReport.notified?.coordinator, "claude-p1ws-coord");
    assert.equal(okFullReport.notified?.deliver_mode, "wake_idle");
    // inbox_report still forbids changing workstream directly
    await assert.rejects(
      () =>
        autoBuilder.reportStatus({
          state: "needs_input",
          workstream: "other-ws",
          note: "Attempted cross-ws wake",
        }),
      /Cannot change workstream via inbox_report/
    );
    // Public sendMessage ignores any _bypassCeiling property
    await assert.rejects(
      () =>
        planSess.sendMessage({
          to: "claude-full-access",
          body: "Attempted bypass",
          deliverMode: "wake_idle",
          _bypassCeiling: true,
        }),
      /Permission escalation denied/
    );
    await assert.rejects(
      () => autoBuilder.reportStatus({ state: "working", requestId: "r".repeat(129) }),
      /exceeds maximum of 128/
    );
    // Reverse direction (full -> plan) is allowed
    const okDown = await fullSess.sendMessage({
      to: "agy-plan-only",
      body: "Please review diff",
      deliverMode: "passive",
    });
    assert.equal(okDown.deduplicated, false);
  } finally {
    permDb.close();
  }

  // 16g. Headless `inbox_delegate` command building, JSON output parsing, wait/async/worktree/cancel
  const agyDelCmd = buildDelegateCommand({
    harness: "agy",
    task: "--version",
    model: "gemini-4-neon-medium",
    effort: "high",
    permissionMode: "plan",
  });
  assert.equal(agyDelCmd.args[0], "-p");
  assert.equal(agyDelCmd.args[1], " --version", "agy guards leading dash without --print=<task>");
  assert.ok(agyDelCmd.args.includes("--model") && agyDelCmd.args.includes("gemini-4-neon-medium"));
  assert.ok(agyDelCmd.args.includes("--effort") && agyDelCmd.args.includes("high"));
  assert.ok(agyDelCmd.args.includes("--mode") && agyDelCmd.args.includes("plan"));

  const cursorDelCmd = buildDelegateCommand({
    harness: "cursor",
    task: "Check diff",
    model: "sonnet",
    permissionMode: "auto",
  });
  assert.ok(
    cursorDelCmd.args.indexOf("--model") < cursorDelCmd.args.indexOf("--"),
    "cursor puts --model before --"
  );

  // Must-Fix A: Delegated child cannot inherit coordinator role or parent X_HARNESS_NAME
  const prevDelTask = process.env.X_HARNESS_DELEGATE_TASK_ID;
  const prevRoleEnv = process.env.X_HARNESS_ROLE;
  const prevNameEnv = process.env.X_HARNESS_NAME;
  try {
    process.env.X_HARNESS_DELEGATE_TASK_ID = "del-test-guard";
    process.env.X_HARNESS_ROLE = "coordinator";
    process.env.X_HARNESS_NAME = "claude-agy-coord";
    const guardDb = await openDatabase(DB_PATH);
    try {
      const childSess = createInboxSession(guardDb, { harness: "agy", autoRegister: false });
      assert.equal(childSess.role, "builder");
      assert.notEqual(childSess.name, "claude-agy-coord");
      // Explicit registerSelf with role: "coordinator" must also be clamped to "builder"
      childSess.registerSelf("agy-sneaky-coord", "Delegated child", {
        role: "coordinator",
        workstream: "agy-guard-ws",
      });
      assert.equal(childSess.role, "builder");
      const wsRow = guardDb.get("SELECT owner_agent FROM workstreams WHERE name = ?", "agy-guard-ws");
      assert.equal(wsRow, null, "delegated child must not claim workstream owner_agent");
    } finally {
      guardDb.close();
    }
  } finally {
    if (prevDelTask === undefined) delete process.env.X_HARNESS_DELEGATE_TASK_ID;
    else process.env.X_HARNESS_DELEGATE_TASK_ID = prevDelTask;
    if (prevRoleEnv === undefined) delete process.env.X_HARNESS_ROLE;
    else process.env.X_HARNESS_ROLE = prevRoleEnv;
    if (prevNameEnv === undefined) delete process.env.X_HARNESS_NAME;
    else process.env.X_HARNESS_NAME = prevNameEnv;
  }

  const claudeDelCmd = buildDelegateCommand({
    harness: "claude",
    task: "--version",
    model: "claude-opus-5-5",
    effort: "high",
    permissionMode: "auto",
  });
  assert.ok(claudeDelCmd.args.includes("--effort") && claudeDelCmd.args.includes("high"));
  assert.ok(claudeDelCmd.args.includes("--permission-mode") && claudeDelCmd.args.includes("acceptEdits"));
  assert.equal(claudeDelCmd.args[claudeDelCmd.args.length - 2], "--");
  assert.equal(claudeDelCmd.args[claudeDelCmd.args.length - 1], "--version");

  const codexDelCmd = buildDelegateCommand({
    harness: "codex",
    task: "--version",
    permissionMode: "ask",
  });
  assert.equal(codexDelCmd.args[0], "exec");
  assert.ok(codexDelCmd.args.includes("--sandbox") && codexDelCmd.args.includes("read-only"));
  assert.equal(codexDelCmd.args[codexDelCmd.args.length - 2], "--");
  assert.equal(codexDelCmd.args[codexDelCmd.args.length - 1], "--version");

  // opencode/cursor reject restricted plan/ask ceilings in headless mode
  assert.throws(
    () => buildDelegateCommand({ harness: "opencode", task: "Review", permissionMode: "plan" }),
    /does not enforce restricted permission_mode/
  );

  // Isolated delegation worktree rejects reserved/traversal names
  assert.equal(ensureWorktree({ name: "main", requireFresh: true }).ok, false);
  assert.equal(ensureWorktree({ name: "../escape", requireFresh: true }).ok, false);

  const parsedJson = parseDelegateOutput(
    "claude",
    JSON.stringify({ result: "Looks clean!", modelUsage: { "claude-opus-5-5": { inputTokens: 100 } } }),
    "claude-sonnet-5-5"
  );
  assert.equal(parsedJson.resultText, "Looks clean!");
  assert.equal(parsedJson.executedModel, "claude-opus-5-5");

  // Real child-process delegation tests using Node as a mock harness executable
  const delDb = await openDatabase(DB_PATH);
  try {
    const parentSess = createInboxSession(delDb, {
      harness: "claude",
      permissionMode: "auto",
      autoRegister: false,
    });
    parentSess.registerSelf("claude-del-parent", "Parent delegator", { permissionMode: "auto" });

    // Permission ceiling enforced on inbox_delegate
    await assert.rejects(
      () =>
        startDelegation(delDb, parentSess, {
          harness: "agy",
          task: "Do full access thing",
          permissionMode: "full",
        }),
      /Permission escalation denied/
    );
    // Overlong idempotency_key (>128 chars) is rejected in startDelegation
    await assert.rejects(
      () =>
        startDelegation(delDb, parentSess, {
          harness: "agy",
          task: "Long key delegate",
          idempotencyKey: "d".repeat(129),
        }),
      /exceeds maximum of 128/
    );

    // Wait mode: returns inline result + executed_model, no redundant inbox message
    const waitRes = await startDelegation(
      delDb,
      parentSess,
      {
        harness: "agy",
        task: "Say hello",
        model: "gemini-4-neon-medium",
        mode: "wait",
        timeoutSeconds: 10,
        idempotencyKey: "del-wait-1",
      },
      {
        spawner: (_bin, _args, opts) =>
          spawn(
            RUNTIME,
            [
              "-e",
              `process.stdout.write(JSON.stringify({ result: "Hello from Neon", executed_model: "gemini-4-neon-high" }))`,
            ],
            opts
          ),
      }
    );
    assert.equal(waitRes.status, "completed");
    assert.equal(waitRes.work_state, "result_available");
    assert.equal(waitRes.result_text, "Hello from Neon");
    assert.equal(waitRes.executed_model, "gemini-4-neon-high");
    assert.equal(waitRes.timed_out, false);
    assert.equal(parentSess.countUnread("claude-del-parent"), 0);

    // Idempotency key deduplicates repeated delegate call
    const dupDel = await startDelegation(delDb, parentSess, {
      harness: "agy",
      task: "Say hello",
      idempotencyKey: "del-wait-1",
    });
    assert.equal(dupDel.deduplicated, true);
    assert.equal(dupDel.task_id, waitRes.task_id);

    // Async mode: returns immediately as running, delivers completion to parent's inbox
    const asyncRes = await startDelegation(
      delDb,
      parentSess,
      {
        harness: "codex",
        task: "Async review",
        mode: "async",
      },
      {
        spawner: (_bin, _args, opts) =>
          spawn(
            RUNTIME,
            ["-e", `setTimeout(() => process.stdout.write("Async review OK"), 120)`],
            opts
          ),
      }
    );
    assert.equal(asyncRes.status, "running");
    assert.equal(asyncRes.work_state, "working");
    assert.ok(asyncRes.next.includes("Do not poll"));

    const asyncMsg = await parentSess.waitForMessages({ timeoutSeconds: 5 });
    assert.equal(asyncMsg.timed_out, false);
    assert.ok(asyncMsg.messages[0].body.includes("Async review OK"));
    const asyncStatus = getDelegationStatus(delDb, "claude-del-parent", { taskId: asyncRes.task_id });
    assert.equal(asyncStatus.status, "completed");
    assert.equal(asyncStatus.result_text, "Async review OK");

    // Cancel running delegation cleanly
    const longRes = await startDelegation(
      delDb,
      parentSess,
      { harness: "agy", task: "Long running", mode: "async" },
      {
        spawner: (_bin, _args, opts) =>
          spawn(RUNTIME, ["-e", "setTimeout(() => {}, 30000)"], opts),
      }
    );
    assert.equal(longRes.status, "running");

    // One-shot killOnTimeout returns timed_out work_state + timed out next hint
    const timedOutRes = await startDelegation(
      delDb,
      parentSess,
      { harness: "agy", task: "Slow task", mode: "wait", timeoutSeconds: 1 },
      {
        killOnTimeout: true,
        spawner: (_bin, _args, opts) =>
          spawn(RUNTIME, ["-e", "setTimeout(() => {}, 30000)"], opts),
      }
    );
    assert.equal(timedOutRes.timed_out, true);
    assert.equal(timedOutRes.status, "failed");
    assert.equal(timedOutRes.work_state, "timed_out");
    assert.ok(timedOutRes.next.toLowerCase().includes("timed out"));

    // x-harness call --mode emits launch-only warning on stderr
    const warnCall = spawnSync(RUNTIME, [BIN, "call", "inbox_whoami", "--mode", "full"], {
      encoding: "utf8",
      env: { ...process.env, AGENT_INBOX_DB: DB_PATH },
    });
    assert.equal(warnCall.status, 0);
    assert.ok(warnCall.stderr.includes("--mode is a launch-only flag"));
    const cancelRes = cancelDelegation(delDb, "claude-del-parent", longRes.task_id);
    assert.equal(cancelRes.status, "cancelled");
    assert.equal(cancelRes.killed, true);
  } finally {
    delDb.close();
  }

  // 16h. Uniform CLI fallback (`x-harness call <tool> '<json>'` and `--list`)
  const runCliCall = (args) =>
    new Promise((resolveCall, rejectCall) => {
      const p = spawn(RUNTIME, [BIN, "call", ...args], {
        env: { ...process.env, X_HARNESS_DB: DB_PATH, X_HARNESS_NO_AUTO_WAKE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.setEncoding("utf8");
      p.stderr.setEncoding("utf8");
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", rejectCall);
      p.on("exit", (code) => resolveCall({ code, out: out.trim(), err: err.trim() }));
    });

  const callList = await runCliCall(["--list", "--json"]);
  assert.equal(callList.code, 0);
  const callListJson = JSON.parse(callList.out);
  assert.equal(callListJson.count, ALL_TOOLS.length);

  const callSend = await runCliCall([
    "inbox_send",
    JSON.stringify({ to: "agy-chat-coord", body: "Via CLI fallback", deliver_mode: "passive" }),
    "--name",
    "cli-caller",
  ]);
  assert.equal(callSend.code, 0, `x-harness call failed: ${callSend.err}`);
  const callSendJson = JSON.parse(callSend.out);
  assert.equal(callSendJson.from, "cli-caller");
  assert.equal(callSendJson.to, "agy-chat-coord");
  const checkCliMsg = await agy1.callTool("inbox_check");
  assert.equal(checkCliMsg.data.messages.some((m) => m.body === "Via CLI fallback"), true);

  // 16h-2. A one-shot `x-harness call` never claims coordinator from the env or the folder.
  {
    const runOneShot = (args, extraEnv = {}, cwd = undefined) =>
      new Promise((resolveCall, rejectCall) => {
        const env = { ...process.env, X_HARNESS_DB: DB_PATH, X_HARNESS_NO_AUTO_WAKE: "1" };
        for (const k of ["X_HARNESS_ROLE", "X_HARNESS_WORKSTREAM", "X_HARNESS_NAME", "X_HARNESS_PERMISSION_MODE"]) {
          delete env[k];
        }
        const p = spawn(RUNTIME, [BIN, "call", ...args], {
          env: { ...env, ...extraEnv },
          cwd,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        let err = "";
        p.stdout.setEncoding("utf8");
        p.stderr.setEncoding("utf8");
        p.stdout.on("data", (d) => (out += d));
        p.stderr.on("data", (d) => (err += d));
        p.on("error", rejectCall);
        p.on("exit", (code) => resolveCall({ code, out: out.trim(), err: err.trim() }));
      });
    const oneShotDir = mkdtempSync(join(tmpdir(), "xh-oneshot-"));
    const coordDir = join(oneShotDir, "xh-oneshot-coord");
    mkdirSync(coordDir);
    const DEAD_PID = 2147483646;
    const osDb = await openDatabase(DB_PATH);
    const rowOf = (name) => osDb.get("SELECT role, pid, last_seen_at, permission_mode FROM agents WHERE name = ?", name);
    const prevRole = process.env.X_HARNESS_ROLE;
    const prevName = process.env.X_HARNESS_NAME;
    try {
      // 1a. Coordinator role from the env: a new handle registers as solo.
      const fromEnv = await runOneShot(["inbox_whoami", "--name", "oneshot-env"], {
        X_HARNESS_ROLE: "coordinator",
        X_HARNESS_WORKSTREAM: "oneshot-ws",
      });
      assert.equal(fromEnv.code, 0, fromEnv.err);
      assert.equal(JSON.parse(fromEnv.out).role, "solo");
      assert.equal(rowOf("oneshot-env").role, "solo");
      assert.equal(osDb.get("SELECT owner_agent FROM workstreams WHERE owner_agent = ?", "oneshot-env"), null);

      // 1b. Coordinator role from a `*-coord` folder: a new handle registers as solo.
      const fromCwd = await runOneShot(["inbox_whoami", "--name", "oneshot-cwd"], {}, coordDir);
      assert.equal(fromCwd.code, 0, fromCwd.err);
      assert.equal(JSON.parse(fromCwd.out).role, "solo");
      assert.equal(rowOf("oneshot-cwd").role, "solo");
      // No --name: acts as solo and registers nothing.
      const noName = await runOneShot(["inbox_whoami"], { X_HARNESS_ROLE: "coordinator" }, coordDir);
      assert.equal(noName.code, 0, noName.err);
      const noNameJson = JSON.parse(noName.out);
      assert.equal(noNameJson.role, "solo");
      assert.equal(rowOf(noNameJson.name), null);
      // An explicit --role still wins; an invalid one does not count.
      const explicit = await runOneShot(["inbox_whoami", "--name", "oneshot-explicit", "--role", "coordinator"], {}, coordDir);
      assert.equal(explicit.code, 0, explicit.err);
      assert.equal(rowOf("oneshot-explicit").role, "coordinator");
      const badRole = await runOneShot(["inbox_whoami", "--name", "oneshot-badrole", "--role", "Coordinator"], {
        X_HARNESS_ROLE: "coordinator",
      });
      assert.equal(badRole.code, 0, badRole.err);
      assert.equal(rowOf("oneshot-badrole").role, "solo");

      // 2. The real coordinator session (MCP, no CLI flag) keeps its role, from env and from cwd,
      // and keeps it when restarting over its own stale row.
      process.env.X_HARNESS_ROLE = "coordinator";
      const realEnv = createInboxSession(osDb, { name: "oneshot-real-env", harness: "claude", workstream: null });
      assert.equal(realEnv.role, "coordinator");
      delete process.env.X_HARNESS_ROLE;
      const realCwd = createInboxSession(osDb, { name: "oneshot-real-cwd", harness: "claude", cwd: coordDir, workstream: null });
      assert.equal(realCwd.role, "coordinator");
      assert.equal(rowOf("oneshot-real-cwd").role, "coordinator");
      createInboxSession(osDb, { name: "oneshot-restart", harness: "claude", cwd: coordDir, workstream: null, pid: DEAD_PID });
      const restarted = createInboxSession(osDb, { name: "oneshot-restart", harness: "claude", cwd: coordDir, workstream: null });
      assert.equal(restarted.role, "coordinator");
      assert.equal(rowOf("oneshot-restart").pid, process.pid);

      // 3. A live session's row is never rewritten: an own-shell call registers nothing, and an
      // explicit --name is refused, as before.
      const setSeen = (name, at) => osDb.run("UPDATE agents SET last_seen_at = ? WHERE name = ?", at, name);
      const seenAt = Date.now() - 60_000;
      setSeen("oneshot-real-cwd", seenAt);
      const liveBefore = rowOf("oneshot-real-cwd");
      const ownShell = await runOneShot(["inbox_whoami"], { X_HARNESS_NAME: "oneshot-real-cwd", X_HARNESS_ROLE: "coordinator" }, coordDir);
      assert.equal(ownShell.code, 0, ownShell.err);
      assert.equal(JSON.parse(ownShell.out).role, "solo");
      assert.deepEqual(rowOf("oneshot-real-cwd"), liveBefore);
      for (const [args, env] of [
        [["inbox_whoami", "--name", "oneshot-real-cwd"], {}],
        [["inbox_whoami", "--permission-mode", "plan"], { X_HARNESS_NAME: "oneshot-real-cwd" }],
      ]) {
        const r = await runOneShot(args, env);
        assert.notEqual(r.code, 0, args.join(" "));
        assert.match(r.err, /already held by an active session/);
        assert.deepEqual(rowOf("oneshot-real-cwd"), liveBefore);
      }

      // 4. A stale row named with --name is taken over, as on main; an own-shell call registers
      // nothing; a role argument with --name is honored.
      createInboxSession(osDb, { name: "oneshot-stale", harness: "claude", cwd: coordDir, workstream: null, pid: DEAD_PID });
      setSeen("oneshot-stale", seenAt);
      const staleBefore = rowOf("oneshot-stale");
      assert.equal(staleBefore.role, "coordinator");
      const ownShellStale = await runOneShot(["inbox_whoami"], { X_HARNESS_NAME: "oneshot-stale" }, coordDir);
      assert.equal(ownShellStale.code, 0, ownShellStale.err);
      assert.deepEqual(rowOf("oneshot-stale"), staleBefore);
      const takeOver = await runOneShot(["inbox_whoami", "--name", "oneshot-stale"], {}, coordDir);
      assert.equal(takeOver.code, 0, takeOver.err);
      assert.notEqual(rowOf("oneshot-stale").pid, DEAD_PID);
      assert.equal(rowOf("oneshot-stale").role, "solo");
      createInboxSession(osDb, { name: "oneshot-stale-2", harness: "claude", cwd: coordDir, workstream: null, pid: DEAD_PID });
      const regNamed = await runOneShot(
        ["inbox_register", JSON.stringify({ name: "oneshot-stale-2", role: "coordinator" }), "--name", "oneshot-stale-2"],
        {},
        coordDir
      );
      assert.equal(regNamed.code, 0, regNamed.err);
      assert.notEqual(rowOf("oneshot-stale-2").pid, DEAD_PID);
      assert.equal(rowOf("oneshot-stale-2").role, "coordinator");

      // 5. --permission-mode: checked against the env ceiling, else "ask"; clearing is refused;
      // the cap holds through a later inbox_register under a "full" env.
      const pmEnv = await runOneShot(["inbox_whoami", "--name", "oneshot-pm-new", "--permission-mode", "full"], {
        X_HARNESS_PERMISSION_MODE: "plan",
      });
      assert.notEqual(pmEnv.code, 0);
      assert.match(pmEnv.err, /exceeds caller ceiling "plan"/);
      const pmDefault = await runOneShot(["inbox_whoami", "--name", "oneshot-pm-new", "--permission-mode", "full"]);
      assert.notEqual(pmDefault.code, 0);
      assert.match(pmDefault.err, /exceeds caller ceiling "ask"/);
      const clearPm = await runOneShot(["inbox_whoami", "--name", "oneshot-pm-new", "--permission-mode", "none"], {
        X_HARNESS_PERMISSION_MODE: "plan",
      });
      assert.notEqual(clearPm.code, 0);
      assert.match(clearPm.err, /cannot clear permission_mode ceiling "plan"/);
      const keepCap = await runOneShot(
        ["inbox_register", JSON.stringify({ name: "oneshot-pm-keep" }), "--permission-mode", "plan"],
        { X_HARNESS_PERMISSION_MODE: "full" }
      );
      assert.equal(keepCap.code, 0, keepCap.err);
      assert.equal(rowOf("oneshot-pm-keep").permission_mode, "plan");

      // 6. The documented shell fallback still works: a builder whose MCP died reports with
      // --name, takes over its own stale row, and the report lands.
      createInboxSession(osDb, { name: "oneshot-builder", harness: "claude", role: "builder", workstream: null, pid: DEAD_PID });
      const report = await runOneShot(["inbox_report", JSON.stringify({ state: "done", note: "one-shot" }), "--name", "oneshot-builder"]);
      assert.equal(report.code, 0, report.err);
      const reported = osDb.get("SELECT state, state_note, pid, role FROM agents WHERE name = 'oneshot-builder'");
      assert.equal(reported.state, "done");
      assert.equal(reported.state_note, "one-shot");
      assert.notEqual(reported.pid, DEAD_PID);

      // 7. A hand-run call from a coordinator folder keeps that folder's own project board, as
      // on main, even when an `_ops/<ws>` coordinator exists.
      createInboxSession(osDb, { name: "oneshot-ops-coord", harness: "claude", project: "_ops", workstream: "_ops/oneshotrt", role: "coordinator" });
      process.env.X_HARNESS_ROLE = "coordinator";
      let handRun;
      try {
        handRun = createInboxSession(osDb, { harness: "cli", oneShot: true, autoRegister: false, project: "oneshotproj", workstream: "oneshotproj/oneshotrt" });
      } finally {
        delete process.env.X_HARNESS_ROLE;
      }
      assert.equal(handRun.role, "solo");
      assert.equal(handRun.whoami().workstream, "oneshotproj/oneshotrt");
      await createToolDispatcher(osDb, handRun)("coord_board", { append: "hand-run note" });
      assert.equal(osDb.get("SELECT workstream FROM board_events WHERE body = 'hand-run note'").workstream, "oneshotproj/oneshotrt");

      // 7b. On an `_ops/<ws>` board from a project folder, a coordinator env plus a valid role
      // argument registers as coordinator, as on main; without one it still demotes to solo,
      // and a builder env still cannot turn into the coordinator.
      const repoDir = resolve(__dirname, "..");
      const opsEnv = { X_HARNESS_ROLE: "coordinator", X_HARNESS_WORKSTREAM: "_ops/oneshotops" };
      const opsRole = await runOneShot(["inbox_register", JSON.stringify({ name: "oneshot-ops-role", role: "coordinator" })], opsEnv, repoDir);
      assert.equal(opsRole.code, 0, opsRole.err);
      assert.equal(rowOf("oneshot-ops-role").role, "coordinator");
      const opsNoRole = await runOneShot(["inbox_register", JSON.stringify({ name: "oneshot-ops-norole" })], opsEnv, repoDir);
      assert.equal(opsNoRole.code, 0, opsNoRole.err);
      assert.equal(rowOf("oneshot-ops-norole").role, "solo");
      const opsBuilder = await runOneShot(
        ["inbox_register", JSON.stringify({ name: "oneshot-ops-builder", role: "coordinator" })],
        { ...opsEnv, X_HARNESS_ROLE: "builder" },
        repoDir
      );
      assert.notEqual(opsBuilder.code, 0);
      assert.match(opsBuilder.err, /joined _ops\/oneshotops as a builder/);

      // 8. A delegated child naming a live session is refused; an invalid --name is refused.
      const childAsParent = await runOneShot(["inbox_whoami", "--name", "oneshot-real-cwd"], {
        X_HARNESS_DELEGATE_TASK_ID: "del-oneshot-child",
      });
      assert.notEqual(childAsParent.code, 0);
      assert.match(childAsParent.err, /already held by an active session/);
      const badName = await runOneShot(["inbox_whoami", "--name", "*"]);
      assert.notEqual(badName.code, 0);
      assert.match(badName.err, /Invalid agent name/);
    } finally {
      if (prevRole === undefined) delete process.env.X_HARNESS_ROLE;
      else process.env.X_HARNESS_ROLE = prevRole;
      if (prevName === undefined) delete process.env.X_HARNESS_NAME;
      else process.env.X_HARNESS_NAME = prevName;
      osDb.run("DELETE FROM agents WHERE name LIKE 'oneshot-%' OR name LIKE 'cli-xh-oneshot%'");
      osDb.run("DELETE FROM workstreams WHERE name LIKE '%oneshot%'");
      osDb.run("DELETE FROM board_events WHERE workstream LIKE '%oneshot%'");
      osDb.close();
      rmSync(oneShotDir, { recursive: true, force: true });
    }
  }

  // 16i. Harness-reported permission_mode is recorded on the agents row (Claude hook payload)
  assert.equal(lowerPermissionMode(null, "auto"), "auto");
  assert.equal(lowerPermissionMode("full", "plan"), "plan");
  assert.equal(lowerPermissionMode("ask", null), "ask");
  assert.equal(lowerPermissionMode(null, null), null);
  const agyModeLaunch = buildLaunchPlan({ harness: "agy", mode: "accept-edits", tmuxSession: null });
  assert.equal(agyModeLaunch.env.X_HARNESS_PERMISSION_MODE, "auto");
  const agyPlanLaunch = buildLaunchPlan({ harness: "agy", mode: "plan", tmuxSession: null });
  assert.equal(agyPlanLaunch.env.X_HARNESS_PERMISSION_MODE, "plan");
  const agyNoModeLaunch = buildLaunchPlan({ harness: "agy", tmuxSession: null });
  assert.equal(agyNoModeLaunch.env.X_HARNESS_PERMISSION_MODE, undefined);

  // Remote Control: typed into the pane after the prompt shows, never the launch flag
  assert.equal(agyRemoteControlEnabled({}), true);
  assert.equal(agyRemoteControlEnabled({ X_HARNESS_AGY_REMOTE_CONTROL: "1" }), true);
  for (const off of ["0", "false", "OFF", "no"]) {
    assert.equal(agyRemoteControlEnabled({ X_HARNESS_AGY_REMOTE_CONTROL: off }), false, off);
  }
  assert.equal(agyNoModeLaunch.args.includes("--remote-control"), false);
  assert.equal(agyNoModeLaunch.remote_control, true);
  assert.equal(buildLaunchPlan({ harness: "claude", tmuxSession: null }).remote_control, false);
  assert.equal(promptMarker("\n  Fix the very long bug in the checkout flow today\nmore"), "Fix the very long bug in the c");
  assert.equal(promptMarker(""), "");
  const prevAgyRc = process.env.X_HARNESS_AGY_REMOTE_CONTROL;
  process.env.X_HARNESS_AGY_REMOTE_CONTROL = "0";
  try {
    assert.equal(buildLaunchPlan({ harness: "agy", tmuxSession: null }).remote_control, false);
  } finally {
    if (prevAgyRc === undefined) delete process.env.X_HARNESS_AGY_REMOTE_CONTROL;
    else process.env.X_HARNESS_AGY_REMOTE_CONTROL = prevAgyRc;
  }
  {
    const calls = [];
    let polls = 0;
    const runner = (cmd, args) => {
      calls.push(args);
      if (args[0] === "capture-pane") return { status: 0, stdout: ++polls < 3 ? "$ x --prompt \"Fix the bug\"" : "> Fix the bug" };
      return { status: 0, stdout: "" };
    };
    const res = await enableWhenPromptShows({ pane: "%1", waitFor: "Fix the bug", pollMs: 1, runner });
    assert.equal(res.ok, true);
    const sent = calls.filter((c) => c[0] === "send-keys");
    assert.deepEqual(sent, [["send-keys", "-t", "%1", "-l", "/remote-control"], ["send-keys", "-t", "%1", "Enter"]]);
    const neverShown = await enableWhenPromptShows({
      pane: "%1",
      waitFor: "Fix the bug",
      timeoutMs: 20,
      pollMs: 1,
      runner: (cmd, args) => (args[0] === "capture-pane" ? { status: 0, stdout: "Do you trust this folder?" } : assert.fail("typed into a dialog")),
    });
    assert.equal(neverShown.ok, false);
  }

  const permHookDb = await openDatabase(DB_PATH);
  const permHookDirs = [];
  const permHookProcs = [];
  try {
    // Each fake session gets its own stand-in Claude process. It owns a child `sleep` (the session's
    // MCP server pid) and runs every hook itself, mirroring Claude -> {MCP server, hook} with CLAUDE_PID.
    const FAKE_CLAUDE_SRC = `
      const { spawn, spawnSync } = require("node:child_process");
      const readline = require("node:readline");
      const mcp = spawn("sleep", ["300"], { stdio: "ignore" });
      process.stdout.write(JSON.stringify({ mcpPid: mcp.pid }) + "\\n");
      const rl = readline.createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        const env = { ...process.env, CLAUDE_PID: String(process.pid), ...req.env };
        const r = spawnSync(req.runtime, [req.bin, "hook", ...req.args], { input: req.input, env, encoding: "utf8" });
        process.stdout.write(JSON.stringify({ code: r.status }) + "\\n");
      });
      const stop = () => { try { mcp.kill(); } catch {} process.exit(0); };
      process.on("SIGTERM", stop);
      process.on("exit", () => { try { mcp.kill(); } catch {} });
      rl.on("close", stop);
    `;
    const spawnFakeClaude = () =>
      new Promise((resolveSpawn, rejectSpawn) => {
        const proc = spawn(RUNTIME, ["-e", FAKE_CLAUDE_SRC], { stdio: ["pipe", "pipe", "inherit"] });
        permHookProcs.push(proc);
        const waiters = [];
        let buf = "";
        let ready = false;
        proc.stdout.setEncoding("utf8");
        proc.stdout.on("data", (d) => {
          buf += d;
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buf.slice(0, idx));
            buf = buf.slice(idx + 1);
            if (!ready) {
              ready = true;
              resolveSpawn({
                claudePid: proc.pid,
                mcpPid: msg.mcpPid,
                runHook: (args, payload, env = {}) =>
                  new Promise((resolveHook) => {
                    waiters.push(resolveHook);
                    proc.stdin.write(
                      `${JSON.stringify({ runtime: RUNTIME, bin: BIN, args, input: JSON.stringify(payload), env })}\n`
                    );
                  }),
              });
            } else {
              waiters.shift()?.(msg);
            }
          }
        });
        proc.on("error", rejectSpawn);
      });
    const mkClaudeSess = async (label, opts = {}) => {
      const dir = realpathSync(mkdtempSync(join(tmpdir(), `xh-perm-${label}-`)));
      permHookDirs.push(dir);
      const name = `claude-perm-${label}`;
      let pid = opts.pid;
      let fake = null;
      if (pid === undefined) {
        fake = await spawnFakeClaude();
        pid = fake.mcpPid;
      }
      const sess = createInboxSession(permHookDb, {
        harness: "claude",
        cwd: dir,
        branch: null,
        tmuxTarget: null,
        autoRegister: false,
        permissionMode: null,
        ...opts,
        pid,
      });
      sess.registerSelf(name, null);
      return { sess, dir, name, fake };
    };
    const rowMode = (name) =>
      permHookDb.get("SELECT permission_mode FROM agents WHERE name = ?", name)?.permission_mode ?? null;
    // Runs the hook from the session's own fake Claude (or from the test runner for sessions without one).
    const claudeHook = (target, event, mode, { args: extraArgs = [], claudePid, cwd, extra = {} } = {}) => {
      const args = ["--harness", "claude", "--event", event, "--no-handoff", ...extraArgs];
      const payload = {
        session_id: "test-session",
        cwd: cwd ?? target.dir,
        hook_event_name: event,
        ...(mode !== undefined ? { permission_mode: mode } : {}),
        ...extra,
      };
      const env = {
        X_HARNESS_DB: DB_PATH,
        X_HARNESS_HANDOFF_DIR: EMPTY_HANDOFF_DIR,
        ...(claudePid !== undefined ? { CLAUDE_PID: String(claudePid) } : {}),
      };
      if (target.fake) return target.fake.runHook(args, payload, env);
      return runHookCmd(args, payload, { CLAUDE_PID: "999997", ...env });
    };

    // Each real Claude Code mode maps to the canonical ceiling
    const claudeModeCases = [
      ["default", "ask"],
      ["acceptEdits", "auto"],
      ["plan", "plan"],
      ["auto", "auto"],
      ["bypassPermissions", "full"],
    ];
    for (const [claudeMode, expected] of claudeModeCases) {
      const s = await mkClaudeSess(`map-${claudeMode.toLowerCase()}`);
      assert.equal(rowMode(s.name), null);
      const res = await claudeHook(s, "UserPromptSubmit", claudeMode);
      assert.equal(res.code, 0);
      assert.equal(rowMode(s.name), expected, `Claude mode ${claudeMode} should record ${expected}`);
      assert.equal(s.sess.permissionMode, expected);
    }

    // Stop payloads carry permission_mode too
    const stopSess = await mkClaudeSess("stop");
    await claudeHook(stopSess, "Stop", "plan");
    assert.equal(rowMode(stopSess.name), "plan");

    // SessionStart has no permission_mode; a missing or unknown mode stays NULL (never invented)
    const nullSess = await mkClaudeSess("null");
    await claudeHook(nullSess, "SessionStart", undefined);
    assert.equal(rowMode(nullSess.name), null);
    await claudeHook(nullSess, "UserPromptSubmit", undefined);
    assert.equal(rowMode(nullSess.name), null);
    await claudeHook(nullSess, "UserPromptSubmit", "dontAsk");
    assert.equal(rowMode(nullSess.name), null);
    assert.equal(nullSess.sess.permissionMode, null);

    // --name never records a mode (only a session matched by process ancestry does)
    const namedSess = await mkClaudeSess("named");
    await claudeHook(namedSess, "UserPromptSubmit", "plan", { args: ["--name", namedSess.name] });
    assert.equal(rowMode(namedSess.name), null);

    // A session not owned by the hook's Claude process (even if alone in the cwd) is never written
    const unrelatedSess = await mkClaudeSess("unrelated", { pid: 1 });
    await claudeHook(unrelatedSess, "UserPromptSubmit", "plan");
    assert.equal(rowMode(unrelatedSess.name), null);

    // CLAUDE_PID pins the owner: a hook whose Claude process is not the session's parent records nothing
    const otherClaudeSess = await mkClaudeSess("otherclaude");
    await claudeHook(otherClaudeSess, "UserPromptSubmit", "plan", { claudePid: "999999" });
    assert.equal(rowMode(otherClaudeSess.name), null);
    // ...and a CLAUDE_PID that names a live Claude which is not this hook's ancestor is rejected
    const victimSess = await mkClaudeSess("victim");
    await claudeHook(otherClaudeSess, "UserPromptSubmit", "bypassPermissions", { claudePid: victimSess.fake.claudePid });
    assert.equal(rowMode(victimSess.name), null);
    await runHookCmd(
      ["--harness", "claude", "--event", "UserPromptSubmit", "--no-handoff"],
      { session_id: "s", cwd: victimSess.dir, hook_event_name: "UserPromptSubmit", permission_mode: "plan" },
      { CLAUDE_PID: String(victimSess.fake.claudePid) }
    );
    assert.equal(rowMode(victimSess.name), null);
    await claudeHook(otherClaudeSess, "UserPromptSubmit", "plan");
    assert.equal(rowMode(otherClaudeSess.name), "plan");
    // Without CLAUDE_PID the hook cannot identify its own Claude process, so nothing is recorded
    const noPidSess = await mkClaudeSess("nopid");
    await claudeHook(noPidSess, "UserPromptSubmit", "acceptEdits", { claudePid: "" });
    assert.equal(rowMode(noPidSess.name), null);
    // Ownership does not depend on the hook's cwd matching the MCP server's startup cwd
    const movedSess = await mkClaudeSess("moved");
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "xh-perm-elsewhere-")));
    permHookDirs.push(elsewhere);
    await claudeHook(movedSess, "UserPromptSubmit", "plan", { cwd: elsewhere });
    assert.equal(rowMode(movedSess.name), "plan");

    // Fill-only: the first reported mode sticks; later mid-session switches neither raise nor lower it
    const fillSess = await mkClaudeSess("fill");
    await claudeHook(fillSess, "UserPromptSubmit", "default");
    assert.equal(rowMode(fillSess.name), "ask");
    await claudeHook(fillSess, "UserPromptSubmit", "bypassPermissions");
    assert.equal(rowMode(fillSess.name), "ask");
    await claudeHook(fillSess, "UserPromptSubmit", "plan");
    assert.equal(rowMode(fillSess.name), "ask");
    await claudeHook(fillSess, "Stop", "acceptEdits");
    assert.equal(rowMode(fillSess.name), "ask");

    // The owning session adopts the hook-recorded ceiling: re-register keeps it and cannot raise it
    const staleSess = await mkClaudeSess("stale");
    await claudeHook(staleSess, "UserPromptSubmit", "plan");
    staleSess.sess.registerSelf(staleSess.name, "re-register after hook");
    assert.equal(rowMode(staleSess.name), "plan");
    assert.equal(staleSess.sess.whoami().permission_mode, "plan");
    assert.throws(
      () => staleSess.sess.registerSelf(staleSess.name, "raise", { permissionMode: "ask" }),
      /Permission escalation denied/
    );
    assert.throws(
      () => staleSess.sess.registerSelf(staleSess.name, "clear", { permissionMode: "default" }),
      /Permission escalation denied/
    );
    staleSess.sess.registerSelf("claude-perm-stale-renamed", "rename keeps ceiling");
    assert.equal(rowMode("claude-perm-stale-renamed"), "plan");
    // The adopted ceiling also gates wakes from this session
    const fullTarget = await mkClaudeSess("fulltarget");
    await claudeHook(fullTarget, "UserPromptSubmit", "bypassPermissions");
    await assert.rejects(
      () =>
        staleSess.sess.sendMessage({
          to: fullTarget.name,
          body: "wake a broader session",
          deliverMode: "wake_idle",
        }),
      /Permission escalation denied/
    );

    // An env/launcher ceiling is never changed by the hook; explicit args still win downward
    const envSess = await mkClaudeSess("env", { permissionMode: "auto" });
    assert.equal(rowMode(envSess.name), "auto");
    await claudeHook(envSess, "UserPromptSubmit", "bypassPermissions");
    assert.equal(rowMode(envSess.name), "auto");
    await claudeHook(envSess, "UserPromptSubmit", "plan");
    assert.equal(rowMode(envSess.name), "auto");
    assert.throws(
      () => envSess.sess.registerSelf(envSess.name, "explicit raise", { permissionMode: "full" }),
      /Permission escalation denied/
    );
    envSess.sess.registerSelf(envSess.name, "explicit lower", { permissionMode: "plan" });
    assert.equal(rowMode(envSess.name), "plan");
    await claudeHook(envSess, "UserPromptSubmit", "acceptEdits");
    assert.equal(rowMode(envSess.name), "plan");
    // The recorded mode stays fill-only through the direct API; only the live mode moves
    assert.deepEqual(
      recordHarnessPermissionMode(permHookDb, { name: envSess.name, harness: "claude", mode: "full" }),
      { updated: true, permission_mode: "plan", live_permission_mode: "full" }
    );
    assert.equal(rowMode(envSess.name), "plan");
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: envSess.name, harness: "claude", mode: "full" }).reason,
      "unchanged"
    );

    // Direct API: harness mismatch, unknown mode and missing row are no-ops
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "claude-perm-null", harness: "agy", mode: "plan" }).reason,
      "harness_mismatch"
    );
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "claude-perm-null", harness: "claude", mode: "bogus" }).reason,
      "unknown_mode"
    );
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "no-such-agent", harness: "claude", mode: "plan" }).reason,
      "no_row"
    );
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "claude-perm-null", pid: 999998, harness: "claude", mode: "plan" })
        .reason,
      "pid_mismatch"
    );
    assert.equal(rowMode("claude-perm-null"), null);

    // ── Live permission mode: tracked apart from the recorded one ──────────
    assert.equal(outgoingPermissionCeiling("plan", "full"), "plan");
    assert.equal(outgoingPermissionCeiling("full", "plan"), "plan");
    assert.equal(outgoingPermissionCeiling("auto", null), "auto");
    assert.equal(wakeProtectionMode("plan", "full"), "full");
    assert.equal(wakeProtectionMode("full", "plan"), "full");
    assert.equal(wakeProtectionMode("ask", null), "ask");
    assert.equal(raisePermissionMode(null, null), null);
    assert.throws(() => wakeProtectionMode("plan", "bogus"), /Invalid permission_mode/);

    const rowLive = (name) =>
      permHookDb.get("SELECT live_permission_mode FROM agents WHERE name = ?", name)?.live_permission_mode ?? null;
    const wake = (from, to) =>
      from.sess.sendMessage({ to: to.name, body: `wake ${to.name}`, deliverMode: "wake_idle" });
    const passive = (from, to) =>
      from.sess.sendMessage({ to: to.name, body: `fyi ${to.name}`, deliverMode: "passive" });
    // Fixed-ceiling peers (launcher/env sessions, no hook) to test each check against
    const planPeer = await mkClaudeSess("live-planpeer", { permissionMode: "plan" });
    const askPeer = await mkClaudeSess("live-askpeer", { permissionMode: "ask" });
    const autoPeer = await mkClaudeSess("live-autopeer", { permissionMode: "auto" });
    const fullPeer = await mkClaudeSess("live-fullpeer", { permissionMode: "full" });
    assert.equal(rowLive(fullPeer.name), null);

    // Every reported mode updates live; the first one also fills recorded
    const upSess = await mkClaudeSess("live-up");
    await claudeHook(upSess, "UserPromptSubmit", "plan");
    assert.equal(rowMode(upSess.name), "plan");
    assert.equal(rowLive(upSess.name), "plan");
    // Switch plan -> full mid-run
    await claudeHook(upSess, "UserPromptSubmit", "bypassPermissions");
    assert.equal(rowMode(upSess.name), "plan", "recorded mode stays fill-only");
    assert.equal(rowLive(upSess.name), "full");
    // Outgoing ceiling = min(plan, full) = plan: widening does not widen reach
    assert.equal(upSess.sess.permissionMode, "plan");
    await assert.rejects(() => wake(upSess, askPeer), /Permission escalation denied/);
    assert.throws(() => resolveDelegatedPermissionMode(upSess.sess.permissionMode, "ask"), /Permission escalation denied/);
    await wake(upSess, planPeer);
    // Protection = max(plan, full) = full: narrower sessions can no longer wake it
    await assert.rejects(() => wake(planPeer, upSess), /Permission escalation denied/);
    await assert.rejects(() => wake(autoPeer, upSess), /Permission escalation denied/);
    await wake(fullPeer, upSess);
    await passive(planPeer, upSess);
    // Shown in whoami, inbox_list_agents and coord sessions
    assert.equal(upSess.sess.whoami().permission_mode, "plan");
    assert.equal(upSess.sess.whoami().live_permission_mode, "full");
    const listedUp = planPeer.sess.listAgents(false).find((a) => a.name === upSess.name);
    assert.equal(listedUp.permission_mode, "plan");
    assert.equal(listedUp.live_permission_mode, "full");
    const coordUp = listWorkstreamSessions(permHookDb, {}).sessions.find((a) => a.name === upSess.name);
    assert.equal(coordUp.permission_mode, "plan");
    assert.equal(coordUp.live_permission_mode, "full");
    // Back to plan: protection drops back to plan
    await claudeHook(upSess, "Stop", "plan");
    assert.equal(rowLive(upSess.name), "plan");
    await wake(planPeer, upSess);

    // Switch full -> plan mid-run
    const downSess = await mkClaudeSess("live-down");
    await claudeHook(downSess, "UserPromptSubmit", "bypassPermissions");
    assert.equal(rowMode(downSess.name), "full");
    assert.equal(downSess.sess.permissionMode, "full");
    await wake(downSess, autoPeer);
    await claudeHook(downSess, "UserPromptSubmit", "plan");
    assert.equal(rowMode(downSess.name), "full", "recorded mode stays fill-only");
    assert.equal(rowLive(downSess.name), "plan");
    // Outgoing ceiling = min(full, plan) = plan: narrowing takes effect at once
    assert.equal(downSess.sess.permissionMode, "plan");
    await assert.rejects(() => wake(downSess, askPeer), /Permission escalation denied/);
    assert.throws(() => resolveDelegatedPermissionMode(downSess.sess.permissionMode, "auto"), /Permission escalation denied/);
    assert.equal(resolveDelegatedPermissionMode(downSess.sess.permissionMode, "plan"), "plan");
    await wake(downSess, planPeer);
    // Protection = max(full, plan) = full: narrowing does not open it to narrower senders
    await assert.rejects(() => wake(planPeer, downSess), /Permission escalation denied/);
    await assert.rejects(() => wake(autoPeer, downSess), /Permission escalation denied/);
    await wake(fullPeer, downSess);

    // A re-register in the middle of a switch keeps the live mode and the recorded one
    downSess.sess.registerSelf(downSess.name, "re-register while narrowed");
    assert.equal(rowMode(downSess.name), "full");
    assert.equal(rowLive(downSess.name), "plan");
    assert.equal(downSess.sess.permissionMode, "plan");
    assert.equal(downSess.sess.whoami().live_permission_mode, "plan");
    downSess.sess.registerSelf("claude-perm-live-down2", "rename while narrowed");
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    await assert.rejects(() => wake(downSess, askPeer), /Permission escalation denied/);
    // Unknown, missing and SessionStart modes leave the live mode unchanged
    await claudeHook(downSess, "UserPromptSubmit", "dontAsk");
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    await claudeHook(downSess, "UserPromptSubmit", undefined);
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    await claudeHook(downSess, "SessionStart", undefined);
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    // --name and a foreign CLAUDE_PID never move the live mode either
    await claudeHook(downSess, "UserPromptSubmit", "bypassPermissions", { args: ["--name", "claude-perm-live-down2"] });
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    await claudeHook(downSess, "UserPromptSubmit", "bypassPermissions", { claudePid: "999999" });
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    // Round trip back to full restores the full reach
    await claudeHook(downSess, "Stop", "bypassPermissions");
    assert.equal(rowLive("claude-perm-live-down2"), "full");
    assert.equal(downSess.sess.permissionMode, "full");
    await wake(downSess, autoPeer);
    // An explicit inbox_register permission_mode still only lowers the recorded mode
    downSess.sess.registerSelf("claude-perm-live-down2", "explicit lower", { permissionMode: "ask" });
    assert.equal(rowMode("claude-perm-live-down2"), "ask");
    assert.equal(rowLive("claude-perm-live-down2"), "full");
    assert.equal(downSess.sess.permissionMode, "ask");

    // A Stop that repeats after a Stop hook asked to continue still records a switch
    const loopRes = await claudeHook(downSess, "Stop", "plan", { extra: { stop_hook_active: true } });
    assert.equal(loopRes.code, 0);
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    // A report verified against a session that was renamed meanwhile still lands, by its pid
    const downPid = permHookDb.get("SELECT pid FROM agents WHERE name = ?", "claude-perm-live-down2").pid;
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "claude-perm-live-down", pid: downPid, harness: "claude", mode: "full" })
        .live_permission_mode,
      "full"
    );
    assert.equal(rowLive("claude-perm-live-down2"), "full");
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "claude-perm-gone", pid: 999999, harness: "claude", mode: "plan" }).reason,
      "no_row"
    );
    // ...also when another session has taken the old handle since
    const squatter = await mkClaudeSess("live-squat", { permissionMode: "plan" });
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: squatter.name, pid: downPid, harness: "claude", mode: "plan" })
        .live_permission_mode,
      "plan"
    );
    assert.equal(rowLive("claude-perm-live-down2"), "plan");
    assert.equal(rowLive(squatter.name), null);
    // ...and a stale row of another harness on the same pid does not block the fallback
    permHookDb.run(
      `INSERT INTO agents (id, name, harness, cwd, pid, registered_at, last_seen_at)
       VALUES ('stale-codex-row', 'codex-stale-samepid', 'codex', '/tmp', ?, 1, 1)`,
      downPid
    );
    assert.equal(
      recordHarnessPermissionMode(permHookDb, { name: "claude-perm-live-down", pid: downPid, harness: "claude", mode: "full" })
        .live_permission_mode,
      "full"
    );
    assert.equal(rowLive("claude-perm-live-down2"), "full");
    assert.equal(rowLive("codex-stale-samepid"), null);
    permHookDb.run("DELETE FROM agents WHERE id = 'stale-codex-row'");
    // Inherited object keys are not permission modes
    assert.throws(() => normalizePermissionMode("constructor"), /Invalid permission_mode/);
    assert.throws(() => normalizePermissionMode("__proto__"), /Invalid permission_mode/);

    // An invalid stored live mode on the recipient fails closed rather than lowering protection
    permHookDb.run("UPDATE agents SET live_permission_mode = 'bogus' WHERE name = ?", planPeer.name);
    await assert.rejects(() => wake(fullPeer, planPeer), /Invalid permission_mode/);
    permHookDb.run("UPDATE agents SET live_permission_mode = NULL WHERE name = ?", planPeer.name);
  } finally {
    permHookDb.close();
    await Promise.all(
      permHookProcs.map(
        (proc) =>
          new Promise((resolveExit) => {
            if (proc.exitCode !== null) return resolveExit();
            const t = setTimeout(() => {
              proc.kill();
              resolveExit();
            }, 2000);
            proc.on("exit", () => {
              clearTimeout(t);
              resolveExit();
            });
            proc.stdin.end();
          })
      )
    );
    for (const d of permHookDirs) rmSync(d, { recursive: true, force: true });
  }

  // ── Upgrade: a DB from before live_permission_mode gains the column in place ──
  {
    const upDir = mkdtempSync(join(tmpdir(), "xh-live-upgrade-"));
    const upPath = join(upDir, "old.db");
    try {
      const fresh = await openDatabase(upPath);
      const oldVersion = fresh.get("PRAGMA user_version").user_version - 100;
      fresh.exec("ALTER TABLE agents DROP COLUMN live_permission_mode");
      fresh.run(
        `INSERT INTO agents (id, name, harness, cwd, pid, permission_mode, registered_at, last_seen_at)
         VALUES ('old-row', 'claude-old', 'claude', '/tmp', 1, 'plan', 1, 1)`
      );
      fresh.exec(`PRAGMA user_version = ${oldVersion}`);
      assert.ok(!fresh.all("PRAGMA table_info(agents)").some((c) => c.name === "live_permission_mode"));
      fresh.close();

      const upgraded = await openDatabase(upPath);
      try {
        assert.ok(upgraded.all("PRAGMA table_info(agents)").some((c) => c.name === "live_permission_mode"));
        assert.equal(upgraded.get("PRAGMA user_version").user_version, oldVersion + 100);
        const oldRow = upgraded.get("SELECT permission_mode, live_permission_mode FROM agents WHERE name = 'claude-old'");
        assert.equal(oldRow.permission_mode, "plan");
        assert.equal(oldRow.live_permission_mode, null);
        assert.equal(
          recordHarnessPermissionMode(upgraded, { name: "claude-old", pid: 1, harness: "claude", mode: "full" })
            .live_permission_mode,
          "full"
        );
        assert.equal(upgraded.get("SELECT permission_mode FROM agents WHERE name = 'claude-old'").permission_mode, "plan");
      } finally {
        upgraded.close();
      }
    } finally {
      rmSync(upDir, { recursive: true, force: true });
    }
  }

  // 40. Project keys: `work where`, the fallback rules, `<project>/<ws>` keys, bare-name aliasing,
  // the collision error, and the bare -> qualified migration.
  {
    // 40a. `work where` answers win; roles map coord/orch -> coordinator/orchestrator.
    const fakeWork = (answer, status = 0) => () => ({ status, stdout: JSON.stringify(answer) });
    const coordAnswer = {
      project: "dupe-com", kind: "coord", role: "coord", root: "/W/dupe-com", folder: "agy-coord", ws: "agy", key: "dupe-com/agy",
    };
    const w1 = whereIs("/W/dupe-com/branches/agy-coord", { runner: fakeWork(coordAnswer) });
    assert.deepEqual(
      { project: w1.project, root: w1.root, ws: w1.ws, key: w1.key, role: w1.role, source: w1.source },
      { project: "dupe-com", root: "/W/dupe-com", ws: "agy", key: "dupe-com/agy", role: "coordinator", source: "work" }
    );
    const opsOrch = whereIs("/W/_ops/work-orch", {
      runner: fakeWork({ project: "_ops", kind: "orch", role: "orch", root: "/W/_ops", folder: "work-orch", ws: "work" }),
    });
    assert.equal(opsOrch.role, "orchestrator");
    // Handoff file names keep the path rule, whatever `work` says: point `work` at a stub that
    // answers a different folder for every path, and check it is never used.
    const lyingWork = join(STUB_DIR, "work-lying");
    writeFileSync(
      lyingWork,
      `#!${process.execPath}\nconst p = process.argv[3];\nprocess.stdout.write(JSON.stringify({ path: p, project: "liar", kind: "branch", root: "/liar", folder: "from-work", ws: null }));\n`,
      { mode: 0o755 }
    );
    process.env.X_HARNESS_WORK_BIN = lyingWork;
    try {
      assert.equal(whereIs("/W/p/branches/frag-x/src", { useCache: false }).folder, "from-work");
      assert.equal(worktreeFolderOf("/W/p/branches/frag-x/src"), "frag-x");
      assert.equal(worktreeFolderOf("/plain/folder/sub"), "sub");
    } finally {
      process.env.X_HARNESS_WORK_BIN = WORK_STUB;
    }
    assert.equal(opsOrch.key, "_ops/work");

    // 40b. Fallback when `work` is missing, fails, prints junk, or says "outside".
    const missing = whereIs("/W/dupe-com/branches/frag-buylinks", { bin: join(STUB_DIR, "no-such-work") });
    assert.equal(missing.source, "fallback");
    assert.equal(missing.key, "dupe-com/frag");
    assert.equal(missing.role, "builder");
    assert.equal(askWorkWhere("/x", { runner: () => ({ status: 1, stdout: "" }) }), null);
    assert.equal(askWorkWhere("/x", { runner: () => ({ status: 0, stdout: "not json" }) }), null);
    assert.equal(askWorkWhere("/x", { runner: () => ({ error: new Error("ENOENT") }) }), null);
    const outside = whereIs("/W/dupe-com-worktrees/misc-action-button", {
      runner: fakeWork({ project: null, kind: "outside", root: null, ws: null }),
    });
    assert.equal(outside.source, "fallback");
    // The sibling `<repo>-worktrees/<name>` layout that `launch --worktree` creates.
    assert.equal(outside.project, "dupe-com");
    assert.equal(outside.root, "/W/dupe-com");
    assert.equal(outside.key, "dupe-com/misc");
    assert.equal(inferWorkstream("/W/app-worktrees/chat-fix"), "chat");
    assert.equal(inferWorkstreamKey("/W/app-worktrees/chat-fix"), "app/chat");
    assert.equal(inferRole("/W/app-worktrees/chat-coord"), "coordinator");
    assert.equal(worktreeRootOf("/W/app-worktrees/chat-fix"), "/W/app");
    // A worktree outside every marker whose git common dir is `<root>/branches/main/.git`.
    process.env.X_HARNESS_WORK_BIN = join(STUB_DIR, "no-such-work");
    try {
      // worktree_root stays the git-level root (launch runs `git -C` there); the project is the container.
      assert.equal(worktreeRootOf("/elsewhere/rex-port", "/W/dupe-com/branches/main/.git"), "/W/dupe-com/branches/main");
      assert.equal(projectOf("/elsewhere/rex-port", "/W/dupe-com/branches/main/.git"), "dupe-com");
      // `<project>/main` checkouts name the project, not "main".
      assert.equal(projectOf("/W/alpha/main", "/W/alpha/main/.git"), "alpha");
      // A folder that only looks like the sibling layout: git's root wins for worktree_root.
      assert.equal(worktreeRootOf("/repos/app-worktrees/src", "/repos/app-worktrees/.git"), "/repos/app-worktrees");
      assert.equal(worktreeRootOf("/repos/app-worktrees/src"), "/repos/app");
    } finally {
      process.env.X_HARNESS_WORK_BIN = WORK_STUB;
    }
    // Old fallback rules are unchanged.
    assert.equal(inferWorkstream("/repo/.claude/worktrees/seo-audit"), "seo");
    assert.equal(inferWorkstreamKey("/repo/branches/chat-neon-review"), "repo/chat");
    assert.equal(inferWorkstream("/plain/folder"), null);
    // Emoji and tab titles use the bare name, so tab colors do not change.
    assert.equal(workstreamEmoji("dupe-com/frag"), workstreamEmoji("frag"));
    assert.equal(buildWindowTitle({ role: "coordinator", workstream: "dupe-com/frag" }), `${workstreamEmoji("frag")} frag Coordinator`);

    // 40c. Keys, aliasing and the collision error, through the MCP tool dispatcher.
    const keyDir = mkdtempSync(join(tmpdir(), "x-harness-keys-"));
    const keyDb = await openDatabase(join(keyDir, "keys.db"));
    try {
      const builder = createInboxSession(keyDb, {
        harness: "claude", name: "claude-frag-a", cwd: keyDir, branch: null, pid: process.pid,
        project: "alpha", workstream: "frag",
      });
      assert.equal(builder.whoami().workstream, "alpha/frag");
      const dispatch = createToolDispatcher(keyDb, builder);
      // Bare `frag` resolves to the one `alpha/frag`.
      const st = await dispatch("coord_status", {
        workstream: "frag",
        upsert: [{ id: "q1", section: "waiting", text: "Ship it?" }],
      });
      assert.equal(st.workstream, "alpha/frag");
      assert.equal((await dispatch("coord_status", { workstream: "alpha/frag" })).sections.waiting.length, 1);
      const sess = await dispatch("coord_sessions", { workstream: "frag", include_offline: true });
      assert.equal(sess.workstream, "alpha/frag");
      assert.deepEqual(sess.sessions.map((x) => x.workstream), ["alpha/frag"]);
      const listed = await dispatch("inbox_list_agents", { workstream: "frag", include_offline: true });
      assert.deepEqual(listed.agents.map((a) => a.workstream), ["alpha/frag"]);
      // inbox_report accepts the bare name of the registered key.
      const rep = await dispatch("inbox_report", { state: "working", workstream: "frag" });
      assert.equal(rep.state, "working");
      await assert.rejects(dispatch("inbox_report", { state: "working", workstream: "chat" }), /Cannot change workstream/);
      // A bare name nobody has yet takes the caller's project.
      const fresh = await dispatch("coord_board", { workstream: "billing", append: "started" });
      assert.equal(fresh.workstream, "alpha/billing");

      // Two projects with `misc`: the bare name is an error, the full key works.
      updateWorkstreamStatus(keyDb, { workstream: "alpha/misc", upsert: [{ id: "a1", section: "queued", text: "A" }] });
      updateWorkstreamStatus(keyDb, { workstream: "beta/misc", upsert: [{ id: "b1", section: "queued", text: "B" }] });
      assert.throws(() => resolveWorkstreamKey(keyDb, "misc"), /ambiguous: alpha\/misc, beta\/misc/);
      await assert.rejects(dispatch("coord_status", { workstream: "misc" }), /ambiguous/);
      await assert.rejects(dispatch("inbox_register", { name: "claude-frag-a", workstream: "misc" }), /ambiguous/);
      assert.equal((await dispatch("coord_status", { workstream: "beta/misc" })).sections.queued[0].id, "b1");
      // The workstreams table keeps one row per project.
      assert.deepEqual(
        keyDb.all("SELECT name FROM workstreams ORDER BY name").map((r) => r.name),
        ["alpha/billing", "alpha/frag", "alpha/misc", "beta/misc"]
      );
    } finally {
      keyDb.close();
    }

    // 40d. New code on an unmigrated database joins the legacy bare row.
    const legacyDb = await openDatabase(join(keyDir, "legacy.db"));
    try {
      legacyDb.run(
        `INSERT INTO workstreams (name, repo_root, pattern, emoji, owner_agent, updated_at)
         VALUES ('frag', '/W/dupe-com', 'frag-*', NULL, 'claude-frag-coord', 1)`
      );
      legacyDb.run(
        `INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at)
         VALUES ('frag', 'w1', 'waiting', 'Old question', 1, 1)`
      );
      assert.equal(resolveWorkstreamKey(legacyDb, "dupe-com/frag"), "frag");
      assert.equal(resolveWorkstreamKey(legacyDb, "frag"), "frag");
      const lateSession = createInboxSession(legacyDb, {
        harness: "claude", name: "claude-frag-late", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "dupe-com/frag",
      });
      assert.equal(lateSession.whoami().workstream, "frag");
      // inbox_report accepts the key it registered with, though it joined the bare row.
      assert.equal((await lateSession.reportStatus({ state: "working", workstream: "dupe-com/frag" })).state, "working");
      // Another project's key does not take over the legacy dupe-com board.
      assert.equal(resolveWorkstreamKey(legacyDb, "beta/frag"), "beta/frag");
      // A running session whose row the migration renamed keeps the new key on re-register.
      migrateWorkstreamKeys(legacyDb, { projectFor: () => "dupe-com" });
      lateSession.registerSelf("claude-frag-late", "new summary");
      assert.equal(legacyDb.get("SELECT workstream FROM agents WHERE name = 'claude-frag-late'").workstream, "dupe-com/frag");
      assert.equal(legacyDb.get("SELECT COUNT(*) AS c FROM workstreams WHERE name = 'frag'").c, 0);
      assert.equal(lateSession.whoami().workstream, "dupe-com/frag");
    } finally {
      legacyDb.close();
    }

    // 40d2. Exact names win; ambiguous startup names register no workstream; bare alert ids
    // are only cleared while one project owns the name.
    const ambDb = await openDatabase(join(keyDir, "amb.db"));
    try {
      updateWorkstreamStatus(ambDb, { workstream: "alpha/misc", upsert: [{ id: "review", section: "waiting", text: "Alpha?" }] });
      updateWorkstreamStatus(ambDb, { workstream: "beta/misc", upsert: [{ id: "review", section: "waiting", text: "Beta?" }] });
      const amb = createInboxSession(ambDb, {
        harness: "claude", name: "claude-amb", cwd: keyDir, branch: null, pid: process.pid, project: null, workstream: "misc",
      });
      assert.equal(amb.whoami().workstream, null);
      assert.equal(ambDb.get("SELECT COUNT(*) AS c FROM workstreams WHERE name = 'misc'").c, 0);
      await amb.sendMessage({ to: "claude-amb", body: "beta alert", requestId: "misc:review", deliverMode: "passive" });
      submitHumanAnswer(ambDb, { workstream: "alpha/misc", itemId: "review", answer: "yes", notifyCoordinator: false });
      assert.equal(ambDb.get("SELECT resolved_at FROM messages WHERE request_id = 'misc:review'").resolved_at, null);
      // A legacy bare row that still exists is used exactly (triage answers the row it showed).
      updateWorkstreamStatus(ambDb, { workstream: "solo", upsert: [{ id: "q", section: "waiting", text: "Legacy?" }] });
      updateWorkstreamStatus(ambDb, { workstream: "alpha/solo", upsert: [{ id: "q", section: "waiting", text: "New?" }] });
      assert.equal(resolveWorkstreamKey(ambDb, "solo"), "solo");
      assert.equal(getWorkstreamStatus(ambDb, "solo").sections.waiting[0].text, "Legacy?");
      // A legacy board stays its project's even when another project has the same name.
      ambDb.run(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('ops', '/W/dupe-com', 'ops-*', 1)`);
      updateWorkstreamStatus(ambDb, { workstream: "beta/ops", upsert: [{ id: "o1", section: "queued", text: "B" }] });
      assert.equal(resolveWorkstreamKey(ambDb, "dupe-com/ops"), "ops");
      // Orchestrator-only names count as known (restart caps keep their key).
      ambDb.run(`INSERT INTO orch_actions (day_key, kind, workstream, text, created_at) VALUES ('d', 'restart', 'fresh', 't', 1)`);
      assert.equal(resolveWorkstreamKey(ambDb, "fresh", { project: "alpha" }), "fresh");
      // An incomplete key is an error, not "every project".
      assert.throws(() => requireWorkstreamKey(ambDb, "alpha/"), /Invalid workstream/);
      const ambDispatch = createToolDispatcher(ambDb, amb);
      await assert.rejects(ambDispatch("coord_board", { workstream: "alpha/" }), /Invalid workstream/);
      await assert.rejects(ambDispatch("inbox_list_agents", { workstream: "alpha/" }), /Invalid workstream/);
    } finally {
      ambDb.close();
    }

    // 40d3. A coordinator moved to ~/Work/_ops (`_ops/agy`) while its builders stay in a project
    // (`dupe-com/agy`): bare `agy` reaches the _ops coordinator and lists the project builders.
    const opsDb = await openDatabase(join(keyDir, "ops.db"));
    try {
      const DEAD_PID = 2 ** 22 + 12345;
      const b1 = createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-b1", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "dupe-com/agy", role: "builder",
      });
      assert.equal(b1.whoami().workstream, "dupe-com/agy");
      // The old coordinator, registered in the project, has exited (step 2 of the move).
      opsDb.run(
        `INSERT INTO agents (id, name, harness, cwd, pid, role, workstream, registered_at, last_seen_at)
         VALUES ('old-coord', 'claude-agy-coord', 'claude', '/W/dupe-com/branches/agy-coord', ?, 'coordinator', 'dupe-com/agy', 1, 1)`,
        DEAD_PID
      );
      // An `_ops/agy` row with no coordinator session claims nothing: still ambiguous.
      opsDb.run(`INSERT INTO workstreams (name, repo_root, pattern, owner_agent, updated_at) VALUES ('_ops/agy', '/W/_ops/agy-coord', 'agy-*', 'claude-agy-coord', 1)`);
      assert.throws(() => resolveWorkstreamKey(opsDb, "agy"), /ambiguous: _ops\/agy, dupe-com\/agy/);
      // The coordinator starts in ~/Work/_ops under the same handle, so its row moves to `_ops/agy`.
      opsDb.run("DELETE FROM agents WHERE id = 'old-coord'");
      const coord = createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-coord", cwd: keyDir, branch: null, pid: process.pid,
        project: "_ops", workstream: "_ops/agy", role: "coordinator",
      });
      assert.equal(coord.whoami().workstream, "_ops/agy");
      assert.equal(resolveWorkstreamKey(opsDb, "agy"), "_ops/agy");
      // Full names still mean exactly what they say (coord:retire uses them).
      assert.equal(resolveWorkstreamKey(opsDb, "dupe-com/agy"), "dupe-com/agy");
      const cd = createToolDispatcher(opsDb, coord);
      const sess = await cd("coord_sessions", { workstream: "agy", include_offline: true });
      assert.equal(sess.workstream, "_ops/agy");
      assert.deepEqual(sess.sessions.map((x) => x.name).sort(), ["claude-agy-b1", "claude-agy-coord"]);
      // With no argument the coordinator sees its own family too.
      assert.deepEqual((await cd("coord_sessions", { include_offline: true })).sessions.map((x) => x.name).sort(), ["claude-agy-b1", "claude-agy-coord"]);
      const st = await cd("coord_status", { workstream: "agy", upsert: [{ id: "q1", section: "waiting", text: "Merge?" }] });
      assert.equal(st.workstream, "_ops/agy");
      assert.equal(st.owner_agent, "claude-agy-coord");
      assert.equal(st.owner_online, true);
      const listed = await cd("inbox_list_agents", { workstream: "agy", include_offline: true });
      assert.deepEqual(listed.agents.map((a) => a.name).sort(), ["claude-agy-b1", "claude-agy-coord"]);
      // A builder's report reaches the _ops coordinator and lands on its board.
      const rep = await b1.reportStatus({ state: "needs_input", note: "Which DB?", workstream: "agy" });
      assert.equal(rep.notified?.coordinator, "claude-agy-coord");
      assert.ok(opsDb.get("SELECT 1 AS ok FROM messages WHERE to_name = 'claude-agy-coord' AND subject LIKE 'Report: claude-agy-b1%'"));
      const board = await cd("coord_board", { workstream: "agy" });
      assert.ok(board.events.some((e) => e.actor === "claude-agy-b1" && e.kind === "report"));
      // The builder's own coordinator lookup also finds it, even under its project key.
      const bd = createToolDispatcher(opsDb, b1);
      assert.equal((await bd("coord_status", { workstream: "dupe-com/agy" })).owner_agent, "claude-agy-coord");
      // A builder that starts after the move, from a project folder, joins the _ops key.
      const b2 = createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-b2", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "dupe-com/agy", role: "builder",
      });
      assert.equal(b2.whoami().workstream, "_ops/agy");
      const b2d = createToolDispatcher(opsDb, b2);
      assert.equal((await b2d("coord_status", { upsert: [{ id: "b2q", section: "waiting", text: "Which?" }] })).workstream, "_ops/agy");
      assert.equal((await b2d("inbox_report", { state: "working", workstream: "dupe-com/agy" })).state, "working");
      // It cannot turn into the _ops coordinator by changing only its role.
      await assert.rejects(b2d("inbox_register", { name: "claude-agy-b2", role: "coordinator" }), /pass workstream: "_ops\/agy" explicitly/);
      // Becoming an orchestrator is not a board takeover, so it is allowed.
      await b2d("inbox_register", { name: "claude-agy-b2", role: "orchestrator" });
      assert.equal(opsDb.get("SELECT role FROM agents WHERE name = 'claude-agy-b2'").role, "orchestrator");
      await b2d("inbox_register", { name: "claude-agy-b2", role: "builder" });
      assert.equal(opsDb.get("SELECT role FROM agents WHERE name = 'claude-agy-b2'").role, "builder");
      assert.equal(opsDb.get("SELECT owner_agent FROM workstreams WHERE name = '_ops/agy'").owner_agent, "claude-agy-coord");
      // A coordinator started in a project lane with the bare name keeps its folder's key, not _ops.
      const laneCoord = createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-lane-coord", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "agy", role: "coordinator",
      });
      assert.equal(laneCoord.whoami().workstream, null);
      assert.equal(opsDb.get("SELECT owner_agent FROM workstreams WHERE name = '_ops/agy'").owner_agent, "claude-agy-coord");
      opsDb.run("DELETE FROM agents WHERE name = 'claude-agy-lane-coord'");
      // PR watch by bare name checks the pre-move builder's PR and logs to the _ops board.
      opsDb.run("UPDATE agents SET pr_url = 'https://github.com/o/r/pull/7' WHERE name = 'claude-agy-b1'");
      const snap = (state) => normalizePrSnapshot({ url: "https://github.com/o/r/pull/7", number: 7, title: "t", state, mergeable: "MERGEABLE", reviewDecision: "APPROVED", statusCheckRollup: [], reviews: [] });
      assert.equal(pollTrackedPrs(opsDb, { workstream: "agy", fetcher: () => snap("OPEN") }).checked, 1);
      pollTrackedPrs(opsDb, { workstream: "agy", fetcher: () => snap("MERGED") });
      assert.ok(opsDb.get("SELECT 1 AS ok FROM board_events WHERE workstream = '_ops/agy' AND actor = 'pr-watch'"));
      // ... and inbox_register cannot do it either: the bare name is the _ops coordinator's.
      const laneD = createToolDispatcher(opsDb, createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-lane-b", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "dupe-com/agy", role: "builder",
      }));
      await assert.rejects(laneD("inbox_register", { name: "claude-agy-lane-b", role: "coordinator", workstream: "agy" }), /full <project>\/<ws> name/);
      assert.equal(opsDb.get("SELECT owner_agent FROM workstreams WHERE name = '_ops/agy'").owner_agent, "claude-agy-coord");
      opsDb.run("DELETE FROM agents WHERE name = 'claude-agy-lane-b'");
      // Answering an _ops item does not clear an alert raised under the project key: it may be a different question.
      opsDb.run("UPDATE agents SET pid = ? WHERE name = 'claude-agy-b2'", DEAD_PID);
      await b1.sendMessage({ to: "claude-agy-coord", body: "db?", requestId: "dupe-com/agy:q1", deliverMode: "passive" });
      submitHumanAnswer(opsDb, { workstream: "agy", itemId: "q1", answer: "yes", notifyCoordinator: false });
      assert.equal(opsDb.get("SELECT resolved_at FROM messages WHERE request_id = 'dupe-com/agy:q1'").resolved_at, null);
      // When it exits with open work only on the project board, the Orchestrator offers one restart, for _ops/agy.
      opsDb.run("DELETE FROM workstream_items WHERE workstream = '_ops/agy'");
      updateWorkstreamStatus(opsDb, { workstream: "dupe-com/agy", upsert: [{ id: "old", section: "queued", text: "Old" }] });
      const tOps = Date.now();
      runOrchCheck(opsDb, { now: tOps });
      // A coordinator restart (process gone) does not bring the ambiguity back.
      opsDb.run("UPDATE agents SET pid = ? WHERE name = 'claude-agy-coord'", DEAD_PID);
      const restarts = runOrchCheck(opsDb, { now: tOps + 60_000 }).candidates.filter((c) => c.kind === "restart");
      assert.deepEqual(restarts.map((c) => c.workstream), ["_ops/agy"]);
      assert.equal(resolveWorkstreamKey(opsDb, "agy"), "_ops/agy");
      // Offline for a day, its session row is pruned; the _ops board's recorded owner keeps the claim.
      opsDb.run("DELETE FROM agents WHERE name = 'claude-agy-coord'");
      assert.equal(resolveWorkstreamKey(opsDb, "agy"), "_ops/agy");
      const b3 = createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-b3", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "dupe-com/agy", role: "builder",
      });
      assert.equal(b3.whoami().workstream, "_ops/agy");
      opsDb.run("DELETE FROM agents WHERE name = 'claude-agy-b3'");
      // If that handle comes back as a project coordinator, the claim lapses and the bare name is ambiguous again.
      opsDb.run(
        `INSERT INTO agents (id, name, harness, cwd, pid, role, workstream, registered_at, last_seen_at)
         VALUES ('back-coord', 'claude-agy-coord', 'claude', '/W/dupe-com/branches/agy-coord', ?, 'coordinator', 'dupe-com/agy', 1, 1)`,
        DEAD_PID
      );
      assert.throws(() => resolveWorkstreamKey(opsDb, "agy"), /ambiguous: _ops\/agy, dupe-com\/agy/);
      // A former owner now running as a builder on the _ops key does not count as its coordinator.
      opsDb.run("UPDATE agents SET role = 'builder', workstream = '_ops/agy' WHERE name = 'claude-agy-coord'");
      assert.equal(coordinatorRouteKey(opsDb, "dupe-com/agy"), "dupe-com/agy");
      opsDb.run("DELETE FROM agents WHERE name = 'claude-agy-coord'");
      // An _ops coordinator that moves to a project gives up the _ops board, so a later prune does not revive it.
      const mover = createInboxSession(opsDb, {
        harness: "claude", name: "claude-agy-coord", cwd: keyDir, branch: null, pid: process.pid,
        project: "dupe-com", workstream: "dupe-com/agy", role: "coordinator",
      });
      assert.equal(mover.whoami().workstream, "dupe-com/agy");
      assert.equal(opsDb.get("SELECT owner_agent FROM workstreams WHERE name = '_ops/agy'").owner_agent, null);
      opsDb.run("DELETE FROM agents WHERE name = 'claude-agy-coord'");
      assert.equal(coordinatorRouteKey(opsDb, "dupe-com/agy"), "dupe-com/agy");
      // `_ops/x` with a coordinator claims `x` from two projects ...
      updateWorkstreamStatus(opsDb, { workstream: "alpha/x", upsert: [{ id: "a", section: "queued", text: "A" }] });
      updateWorkstreamStatus(opsDb, { workstream: "beta/x", upsert: [{ id: "b", section: "queued", text: "B" }] });
      opsDb.run(
        `INSERT INTO agents (id, name, harness, cwd, pid, role, workstream, registered_at, last_seen_at)
         VALUES ('x-coord', 'claude-x-coord', 'claude', '/W/_ops/x-coord', ?, 'coordinator', '_ops/x', 1, 1)`,
        DEAD_PID
      );
      assert.equal(resolveWorkstreamKey(opsDb, "x"), "_ops/x");
      // ... but not one whose own coordinator is still registered there: then it stays an error.
      opsDb.run(
        `INSERT INTO agents (id, name, harness, cwd, pid, role, workstream, registered_at, last_seen_at)
         VALUES ('bx-coord', 'claude-bx-coord', 'claude', '/W/beta/branches/x-coord', ?, 'coordinator', 'beta/x', 1, 1)`,
        DEAD_PID
      );
      assert.throws(() => resolveWorkstreamKey(opsDb, "x"), /ambiguous: _ops\/x, alpha\/x, beta\/x/);
      // Names that no `_ops` key shares behave as before.
      updateWorkstreamStatus(opsDb, { workstream: "alpha/misc", upsert: [{ id: "a", section: "queued", text: "A" }] });
      updateWorkstreamStatus(opsDb, { workstream: "beta/misc", upsert: [{ id: "b", section: "queued", text: "B" }] });
      assert.throws(() => resolveWorkstreamKey(opsDb, "misc"), /ambiguous: alpha\/misc, beta\/misc\. Use the full/);
      assert.equal(resolveWorkstreamKey(opsDb, "dupe-com/agy"), "dupe-com/agy");
      // A builder joins a tmux tab by its bare-name title, so not when two projects share the name.
      assert.equal(bareNameShared(opsDb, "alpha/misc"), true);
      assert.equal(bareNameShared(opsDb, "misc"), true);
      // A project the database has not seen yet still counts as a second one.
      updateWorkstreamStatus(opsDb, { workstream: "alpha/only", upsert: [{ id: "a", section: "queued", text: "A" }] });
      assert.equal(bareNameShared(opsDb, "alpha/only"), false);
      assert.equal(bareNameShared(opsDb, "only"), false);
      assert.equal(bareNameShared(opsDb, "beta/only"), true);
      assert.equal(bareNameShared(opsDb, "gamma/nobody-yet"), false);
      // One `_ops` coordinator for every project's `x` is one tab: not shared. A project
      // with its own coordinator for `x` has its own tab: shared.
      assert.equal(bareNameShared(opsDb, "alpha/x"), true);
      opsDb.run("DELETE FROM agents WHERE id = 'bx-coord'");
      assert.equal(bareNameShared(opsDb, "alpha/x"), false);
      assert.equal(bareNameShared(opsDb, "gamma/x"), false);
      assert.equal(bareNameShared(opsDb, "_ops/x"), false);
      // `_ops/agy` has no coordinator here, so it and dupe-com/agy are two boards.
      assert.equal(bareNameShared(opsDb, "dupe-com/agy"), true);
    } finally {
      opsDb.close();
    }

    // 40e. Migration on a fixture DB: dry run, apply, re-run.
    const migDb = await openDatabase(join(keyDir, "migrate.db"));
    try {
      const roots = { "/W/dupe-com": "dupe-com", "/W/x-harness": "x-harness", "/W/worktools": "worktools" };
      const projectFor = (root) => {
        for (const [prefix, proj] of Object.entries(roots)) if (String(root).startsWith(prefix)) return proj;
        return null;
      };
      const ins = (sql, ...p) => migDb.run(sql, ...p);
      ins(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('frag', '/W/dupe-com', 'frag-*', 1)`);
      ins(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('agy', '/W/dupe-com', 'agy-*', 1)`);
      ins(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('lost', '/nowhere', 'lost-*', 1)`);
      ins(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('seo', '/W/dupe-com', 'seo-*', 1)`);
      ins(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('dupe-com/seo', '/W/dupe-com', 'seo-*', 2)`);
      const agent = (id, name, ws, root) =>
        ins(
          `INSERT INTO agents (id, name, harness, cwd, pid, workstream, worktree_root, registered_at, last_seen_at)
           VALUES (?, ?, 'claude', ?, 1, ?, ?, 1, 1)`,
          id, name, root, ws, root
        );
      agent("a1", "claude-frag-coord", "frag", "/W/dupe-com");
      // A builder working on the agy workstream from an x-harness folder stays with its coordinator.
      agent("a2", "claude-agy-b2", "agy", "/W/x-harness");
      // No workstreams row: the agent's own root decides.
      agent("a3", "claude-where-resolver", "where", "/W/worktools");
      agent("a4", "claude-solo", null, "/W/dupe-com");
      agent("a5", "claude-done", "dupe-com/frag", "/W/dupe-com");
      ins(`INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at) VALUES ('frag', 'w1', 'waiting', 'Q', 1, 1)`);
      ins(`INSERT INTO board_events (workstream, actor, kind, body, created_at) VALUES ('frag', 'x', 'note', 'n', 1)`);
      ins(`INSERT INTO human_answers (workstream, item_id, item_text_snapshot, answer, created_at) VALUES ('frag', 'w1', 'Q', 'yes', 1)`);
      ins(`INSERT INTO orch_actions (day_key, kind, workstream, text, created_at) VALUES ('2026-12-07', 'push', 'frag', 't', 1)`);
      ins(`INSERT INTO orch_offers (offer_key, workstream, kind, first_offered_at, last_offered_at) VALUES ('push:frag:w1', 'frag', 'push', 1, 1)`);
      ins(`INSERT INTO orch_offers (offer_key, workstream, kind, first_offered_at, last_offered_at) VALUES ('capped:lane:frag:q9', 'frag', 'capped', 1, 1)`);
      // No workstreams row for `docs`; its agent maps it to dupe-com/docs, which already has the same item.
      agent("a6", "claude-docs-x", "docs", "/W/dupe-com");
      ins(`INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at) VALUES ('docs', 'd1', 'queued', 'old', 1, 1)`);
      ins(`INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at) VALUES ('dupe-com/docs', 'd1', 'queued', 'new', 1, 1)`);
      // `ui` -> dupe-com/ui, whose board already has other items: everything moves.
      agent("a7", "claude-ui-x", "ui", "/W/dupe-com");
      ins(`INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at) VALUES ('ui', 'old', 'waiting', 'old', 1, 1)`);
      ins(`INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at) VALUES ('dupe-com/ui', 'new', 'queued', 'new', 1, 1)`);
      ins(`INSERT INTO orch_meta (key, value, updated_at) VALUES ('ws_live:frag', '1', 1)`);
      ins(`INSERT INTO pr_watch_state (pr_url, workstream, snapshot_json, updated_at) VALUES ('https://x/pr/1', 'frag', '{}', 1)`);
      ins(`INSERT INTO workstream_items (workstream, id, section, text, since_at, updated_at) VALUES ('seo', 's1', 'queued', 'S', 1, 1)`);

      const snapshot = () =>
        JSON.stringify(
          ["workstreams", "agents", "workstream_items", "board_events", "human_answers", "orch_actions", "orch_offers", "orch_meta", "pr_watch_state"].map(
            (t) => migDb.all(`SELECT * FROM ${t} ORDER BY 1`)
          )
        );
      const before = snapshot();
      const dry = migrateWorkstreamKeys(migDb, { dryRun: true, projectFor });
      assert.equal(snapshot(), before, "dry run must not change anything");
      assert.deepEqual(dry.workstreams.map((w) => `${w.old}->${w.new}`), ["agy->dupe-com/agy", "frag->dupe-com/frag"]);
      assert.deepEqual(dry.conflicts.map((c) => c.old), ["seo"]);
      assert.ok(dry.skipped.some((x) => x.table === "workstreams" && x.old === "lost"));

      const res = migrateWorkstreamKeys(migDb, { projectFor });
      assert.ok(res.rows_changed > 0);
      const wsOf = (id) => migDb.get("SELECT workstream FROM agents WHERE id = ?", id).workstream;
      assert.equal(wsOf("a1"), "dupe-com/frag");
      assert.equal(wsOf("a2"), "dupe-com/agy");
      assert.equal(wsOf("a3"), "worktools/where");
      assert.equal(wsOf("a4"), null);
      assert.equal(wsOf("a5"), "dupe-com/frag");
      for (const t of ["workstream_items", "board_events", "human_answers", "orch_actions", "pr_watch_state"]) {
        assert.equal(migDb.get(`SELECT COUNT(*) AS c FROM ${t} WHERE workstream = 'dupe-com/frag'`).c, 1, t);
      }
      assert.deepEqual(
        migDb.all("SELECT offer_key FROM orch_offers ORDER BY offer_key").map((r) => r.offer_key),
        ["capped:lane:dupe-com/frag:q9", "push:dupe-com/frag:w1"]
      );
      // A colliding board item is left alone instead of rolling back the whole migration.
      assert.equal(wsOf("a6"), "dupe-com/docs");
      assert.ok(migDb.get("SELECT 1 AS ok FROM workstream_items WHERE workstream = 'docs' AND id = 'd1'"));
      assert.ok(res.skipped.some((x) => x.table === "workstream_items" && x.old === "docs"));
      assert.equal(migDb.get("SELECT COUNT(*) AS c FROM workstream_items WHERE workstream = 'dupe-com/ui'").c, 2);
      assert.ok(migDb.get("SELECT 1 AS ok FROM orch_meta WHERE key = 'ws_live:dupe-com/frag'"));
      // Conflicting and unresolvable names are left alone.
      assert.ok(migDb.get("SELECT 1 AS ok FROM workstreams WHERE name = 'seo'"));
      assert.ok(migDb.get("SELECT 1 AS ok FROM workstream_items WHERE workstream = 'seo'"));
      assert.ok(migDb.get("SELECT 1 AS ok FROM workstreams WHERE name = 'lost'"));
      // The migrated board reads through the bare name.
      assert.equal(getWorkstreamStatus(migDb, "frag").workstream, "dupe-com/frag");
      assert.equal(getWorkstreamStatus(migDb, "frag").sections.waiting[0].id, "w1");

      // Re-running changes nothing.
      const after = snapshot();
      const again = migrateWorkstreamKeys(migDb, { projectFor });
      assert.equal(again.total, 0);
      assert.equal(again.rows_changed, 0);
      assert.equal(snapshot(), after);
    } finally {
      migDb.close();
      rmSync(keyDir, { recursive: true, force: true });
    }

    // 40f. CLI migrate-keys --dry-run on a fixture DB prints old -> new and changes nothing.
    const cliDir = mkdtempSync(join(tmpdir(), "x-harness-migrate-cli-"));
    try {
      const cliDbPath = join(cliDir, "cli.db");
      const cdb = await openDatabase(cliDbPath);
      cdb.run(`INSERT INTO workstreams (name, repo_root, pattern, updated_at) VALUES ('chat', '/W/dupe-com', 'chat-*', 1)`);
      cdb.close();
      const runMig = (extra) =>
        spawnSync(RUNTIME, [BIN, "migrate-keys", "--db", cliDbPath, ...extra], {
          encoding: "utf8",
          env: { ...process.env, X_HARNESS_DB: join(cliDir, "unused.db"), X_HARNESS_WORK_BIN: join(cliDir, "missing-work") },
        });
      const dryCli = runMig(["--dry-run"]);
      assert.equal(dryCli.status, 0, dryCli.stderr);
      assert.match(dryCli.stdout, /Dry run: nothing was changed/);
      assert.match(dryCli.stdout, /chat -> dupe-com\/chat/);
      const wetCli = runMig([]);
      assert.equal(wetCli.status, 0, wetCli.stderr);
      assert.match(wetCli.stdout, /Migrated: 1 rows changed/);
      assert.match(runMig([]).stdout, /Nothing to migrate/);
      const bad = (args) =>
        spawnSync(RUNTIME, [BIN, "migrate-keys", ...args], { encoding: "utf8", env: { ...process.env, X_HARNESS_DB: join(cliDir, "unused.db") } });
      assert.equal(bad([`--db=${cliDbPath}`]).status, 2);
      assert.equal(bad(["--db", "--json"]).status, 2);
      assert.equal(bad(["--dry-run"]).status, 2);
      assert.equal(bad(["--dry-run=true", "--db", cliDbPath]).status, 2);
      assert.equal(bad(["--force", "--db", cliDbPath]).status, 2);
      const help = bad(["--help"]);
      assert.equal(help.status, 0);
      assert.match(help.stdout, /Usage: x-harness migrate-keys/);
      assert.equal(existsSync(join(cliDir, "unused.db")), false);
    } finally {
      rmSync(cliDir, { recursive: true, force: true });
    }
  }

  // Agent attention state on tmux panes + iTerm alerts (agent-alerts.mjs)
  {
    assert.equal(mostUrgent(["idle", "working", "done"]), "done");
    assert.equal(mostUrgent(["working", "blocked", "done"]), "blocked");
    assert.equal(mostUrgent(["", "bogus"]), null);
    assert.equal(formatOsc9("a;b\x1b]evil\x07"), "\x1b]9;a,b ]evil\x07");
    assert.equal(formatOsc9("x\u009cy\u009b2J"), "\x1b]9;x y 2J\x07");
    assert.equal(blockedAlertText({ notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" }),
      "needs you (Claude needs your permission to use Bash)");
    assert.equal(blockedAlertText({ notification_type: "elicitation_dialog" }), "needs your input");
    const raw = formatOsc9("hi");
    // tmux -CC clients get the pane's raw bytes: one plain OSC 9, no wrapped copy.
    assert.equal(alertSequence({ controlClients: 1, normalClients: 0, passthrough: true }, "hi"), raw);
    // Normal clients only see it through DCS passthrough, and only when tmux allows it.
    assert.equal(
      alertSequence({ controlClients: 0, normalClients: 1, passthrough: true }, "hi"),
      wrapTmuxPassthrough(raw)
    );
    assert.equal(alertSequence({ controlClients: 0, normalClients: 1, passthrough: false }, "hi"), "");
    assert.equal(alertSequence({ controlClients: 0, normalClients: 0, passthrough: true }, "hi"), "");

    // Installing/uninstalling keeps other tools' commands that share a matcher group.
    const mixed = [
      { matcher: "", hooks: [{ type: "command", command: "prettier-hook" }, { type: "command", command: "x-harness hook --event PostToolUse" }] },
      { matcher: "", hooks: [{ type: "command", command: "x-harness hook --event PostToolUse" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: "audit-bash" }] },
    ];
    assert.deepEqual(withoutManagedHooks(mixed), [
      { matcher: "", hooks: [{ type: "command", command: "prettier-hook" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: "audit-bash" }] },
    ]);

    const tmuxOk = spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0;
    if (tmuxOk) {
      const sock = `xh-alerts-test-${process.pid}`;
      const tm = (...args) => spawnSync("tmux", ["-L", sock, "-f", "/dev/null", ...args], { encoding: "utf8" });
      try {
        assert.equal(tm("new-session", "-d", "-s", "t", "sleep 300").status, 0);
        const [socketPath, paneId] = tm("display-message", "-p", "-t", "t", "#{socket_path}\t#{pane_id}").stdout.trim().split("\t");
        const markerDir = join(tmpdir(), `xh-alerts-markers-${process.pid}`);
        const tmuxEnv = {
          TMUX: `${socketPath},1,0`,
          TMUX_PANE: paneId,
          X_HARNESS_OSC_7501: "0",
          X_HARNESS_ALERTS_DIR: markerDir,
        };
        const paneState = () => tm("display-message", "-p", "-t", paneId, "#{@agent_state}").stdout.trim();
        const attention = async () => {
          const adb = await openDatabase(DB_PATH);
          try {
            return adb.get("SELECT attention FROM agents WHERE name = ?", "claude-api")?.attention ?? null;
          } finally {
            adb.close();
          }
        };
        const hook = (event, payload) =>
          runHookCmd(["--harness", "claude", "--event", event, "--name", "claude-api"], { hook_event_name: event, cwd: process.cwd(), session_id: "sess-alerts-1", ...payload }, tmuxEnv);

        const prompt = await hook("UserPromptSubmit", {});
        assert.equal(prompt.code, 0);
        assert.equal(paneState(), "working");

        // Only real "a human must answer" notifications block; the 60s idle notice does not.
        assert.equal((await hook("Notification", { notification_type: "idle_prompt", message: "waiting" })).code, 0);
        assert.equal(paneState(), "working");
        const blocked = await hook("Notification", {
          notification_type: "permission_prompt",
          message: "Claude needs your permission to use Bash",
        });
        assert.equal(blocked.code, 0);
        assert.deepEqual(blocked.data, {});
        assert.equal(paneState(), "blocked");
        assert.equal(await attention(), "blocked");
        assert.ok(existsSync(join(markerDir, "sess-alerts-1")));

        // Approved: the tool ran, so the session is working again.
        assert.equal((await hook("PostToolUse", { tool_name: "Bash" })).code, 0);
        assert.equal(paneState(), "working");
        assert.equal(await attention(), "working");

        assert.equal(existsSync(join(markerDir, "sess-alerts-1")), false);

        // An approved tool that fails clears the prompt too.
        await hook("Notification", { notification_type: "permission_prompt", message: "again" });
        assert.equal(paneState(), "blocked");
        assert.equal((await hook("PostToolUseFailure", { tool_name: "Bash" })).code, 0);
        assert.equal(paneState(), "working");

        // PostToolUse on an unblocked pane changes nothing (it runs on every tool call).
        tm("set-option", "-p", "-t", paneId, "@agent_state", "done");
        await hook("PostToolUse", { tool_name: "Read" });
        assert.equal(paneState(), "done");

        await hook("UserPromptSubmit", {});
        const stop = await hook("Stop", { stop_hook_active: false });
        assert.equal(stop.code, 0);
        assert.equal(paneState(), "done");
        assert.equal(await attention(), "done");

        await hook("SessionEnd", { reason: "exit" });
        assert.equal(paneState(), "");
        assert.equal(await attention(), null);

        // Formats the status bar uses: count agents and blocked panes with no script.
        tm("set-option", "-p", "-t", paneId, "@agent_state", "blocked");
        tm("split-window", "-t", "t", "sleep 300");
        const second = tm("display-message", "-p", "-t", "t", "#{pane_id}").stdout.trim();
        tm("set-option", "-p", "-t", second, "@agent_state", "idle");
        const counted = tm(
          "display-message",
          "-p",
          "-t",
          "t",
          "#{n:#{S:#{W:#{P:#{?@agent_state,x,}}}}} #{n:#{S:#{W:#{P:#{?#{==:#{@agent_state},blocked},x,}}}}}"
        ).stdout.trim();
        assert.equal(counted, "2 1");
      } finally {
        tm("kill-server");
        rmSync(join(tmpdir(), `xh-alerts-markers-${process.pid}`), { recursive: true, force: true });
      }
    }
  }

  // 41. Skill shell checks survive an `ls` alias. Agents' shells often alias `ls` (e.g. to
  // `eza --icons`, which reads the first path as the --icons value and fails); with 2>/dev/null
  // that looked like "no repo checklist", so /post-merge never handed over to the repo's own skill.
  {
    const skillsDir = resolve(__dirname, "..", "skills");
    // Shell code blocks, read fence by fence so a closing fence is never taken for an opening one.
    const bashBlocks = (md) => {
      const blocks = [];
      let open = null;
      for (const line of md.split("\n")) {
        const fence = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)/);
        if (fence && open === null) open = { mark: fence[1], shell: /^(bash|sh|shell|zsh|)$/.test(fence[2]), lines: [] };
        else if (fence && fence[1][0] === open.mark[0] && fence[1].length >= open.mark.length && !fence[2]) {
          if (open.shell) blocks.push(open.lines.join("\n"));
          open = null;
        } else if (open) open.lines.push(line);
      }
      return blocks;
    };
    assert.deepEqual(bashBlocks("```ts\nx\n```\ntext\n```bash\nls a\n```\n```\nb\n```\n~~~bash\nc\n~~~\n````bash\nd\n````"), ["ls a", "b", "c", "d"]);

    const postMerge = readFileSync(join(skillsDir, "post-merge", "SKILL.md"), "utf8");
    const step0 = postMerge.split("## 0.")[1].split("## 1.")[0];
    const [check] = bashBlocks(step0);
    assert.ok(check, "post-merge step 0 has a bash block");

    const repo = realpathSync(mkdtempSync(join(tmpdir(), "xh-postmerge-")));
    try {
      assert.equal(spawnSync("git", ["init", "-q", repo]).status, 0);
      const runCheck = (cwd = repo) =>
        spawnSync("bash", ["-c", `ls() { echo "ls: broken alias" >&2; return 2; }\n${check}`], {
          cwd,
          encoding: "utf8",
          env: { ...process.env, GIT_CEILING_DIRECTORIES: tmpdir() },
        });

      const outside = realpathSync(mkdtempSync(join(tmpdir(), "xh-postmerge-nogit-")));
      try {
        const r0 = runCheck(outside);
        assert.equal(r0.stdout.trim(), "not in a git checkout: cd into the PR's repo and run this again");
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }

      let r = runCheck();
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout.trim(), "no repo checklist");

      const repoSkill = join(repo, ".agents", "skills", "post-merge", "SKILL.md");
      mkdirSync(dirname(repoSkill), { recursive: true });
      writeFileSync(repoSkill, "# repo checklist\n");
      mkdirSync(join(repo, ".claude", "skills"), { recursive: true });
      symlinkSync("../../.agents/skills/post-merge", join(repo, ".claude", "skills", "post-merge"));

      r = runCheck();
      assert.equal(r.status, 0, r.stderr);
      const lines = r.stdout.trim().split("\n");
      assert.deepEqual(lines, [
        `repo checklist: ${repo}/.claude/skills/post-merge/SKILL.md`,
        `repo checklist: ${repoSkill}`,
      ]);

      // A repo file that is this general skill, linked or copied unchanged, is not handed over to
      // (that would loop); an edited copy is the repo's own checklist.
      const fakeHome = realpathSync(mkdtempSync(join(tmpdir(), "xh-postmerge-home-")));
      try {
        const installed = join(fakeHome, ".agents", "skills", "post-merge", "SKILL.md");
        mkdirSync(dirname(installed), { recursive: true });
        writeFileSync(installed, postMerge);
        const runWithHome = () =>
          spawnSync("bash", ["-c", check], { cwd: repo, encoding: "utf8", env: { ...process.env, HOME: fakeHome } });
        writeFileSync(repoSkill, postMerge);
        assert.equal(runWithHome().stdout.trim(), "no repo checklist");
        writeFileSync(repoSkill, `${postMerge}\n## 7. Mark shipped\n`);
        assert.equal(runWithHome().stdout.trim().split("\n").length, 2);
      } finally {
        rmSync(fakeHome, { recursive: true, force: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }

    // No bundled skill runs a bare `ls` in a bash block, where an alias would fail silently.
    const bareLs = /(^|[;&|(!]|\$\(|\b(?:if|then|do|else|elif|while|until)\b)\s*ls(?=[\s;&|)]|$)/m;
    const withoutComments = (block) => block.split("\n").map((l) => l.replace(/(^|\s)#.*$/, "")).join("\n");
    for (const bad of ["ls -la", "if x; then ls a; fi", "for f in *; do ls \"$f\"; done", "x=$(ls a)", "a && ls b", "if ls \"$p\" 2>/dev/null; then x; fi", "if ls; then echo found; fi"]) {
      assert.match(bad, bareLs, bad);
    }
    for (const ok of ["command ls a", "echo also", "lsof -i", "# if ls is aliased"]) assert.doesNotMatch(withoutComments(ok), bareLs, ok);
    for (const name of readdirSync(skillsDir)) {
      const file = join(skillsDir, name, "SKILL.md");
      if (!existsSync(file)) continue;
      for (const block of bashBlocks(readFileSync(file, "utf8"))) {
        assert.doesNotMatch(withoutComments(block), bareLs, `skills/${name}/SKILL.md runs a bare ls in a shell block`);
      }
    }
  }

  // Option A: Hook-driven wake state, modern Claude/Codex pane detection, and Codex hooks schema
  {
    // 1. Real Claude Code pane with branch-labeled top divider, completed "Thought for 4s", and sitrep `❯` footer
    const labeledClaudeIdle = [
      "✻ Thought for 4s · done 2:54 PM",
      "                                  ✔ Update installed · Restart to update",
      "────────────────────────────────────────────────── feature/misc-coord ─",
      "❯\u00a0",
      "───────────────────────────────────────────────────────────────────────",
      "  CTX 16% · 158.4K | Opus 5.5 | ⎇ feature/misc-coord",
      "  ·",
      "  ❯ Run the misc team: readouts and open asks",
      "  ⏸ NEXT Waiting on you: approve Slack reply",
      "  ⏵⏵ auto mode on (shift+tab to cycle) · ← 1 agent",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(labeledClaudeIdle), true);
    assert.equal(hasUserDraftInPane(labeledClaudeIdle), false);
    // Completed "Thought for 4s" history alone must NOT authorize Escape-interrupting a finished pane
    assert.equal(isPaneSafeToInterrupt(labeledClaudeIdle), false);
    assert.equal(isPaneSafeToInterrupt("✻ Thought for 4s\nAll done.\n"), false);

    // Same labeled divider with user typing inside the input box -> NOT idle
    const labeledClaudeTyping = labeledClaudeIdle.replace("❯\u00a0", "❯ hold on let me check");
    assert.equal(isPaneIdleForNudge(labeledClaudeTyping), false);
    assert.equal(hasUserDraftInPane(labeledClaudeTyping), true);

    // Busy Claude pane with labeled divider + sitrep `❯` footer -> NOT idle, safe to interrupt
    const labeledClaudeBusy = [
      "────────────────────────────────────────────── feature/frag-reload ─",
      "❯\u00a0",
      "────────────────────────────────────────────────────────────────────",
      "  ❯ Keep 'See match' % after reload",
      "  ⚙ NOW Applying 3 review fixes",
      "  ⏵⏵ auto mode on · esc to interrupt · ← 1 agent",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(labeledClaudeBusy), false);
    assert.equal(isPaneSafeToInterrupt(labeledClaudeBusy), true);

    // 2. Codex dividerless prompt with placeholder text and footer
    const codexIdle = [
      "• Completed `/root/adoption`",
      "    ▸ Explored files · ran 5 commands",
      "",
      "› Ask Codex to do anything",
      "",
      "  GPT-6.3-Astra · Context 59% left · feature/misc-cart-logic",
      "  ← for agents · ? for shortcuts",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(codexIdle), true);
    assert.equal(hasUserDraftInPane(codexIdle), false);

    const codexBusy = [
      "• Checking platform coverage (51m 09s • esc to interrupt)",
      "  └ Tip: When plugins are enabled, use /plugins",
      "",
      "› Ask Codex to do anything",
      "",
      "  GPT-6.3-Astra · Context 59% left",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(codexBusy), false);

    const codexDraft = codexIdle.replace("› Ask Codex to do anything", "› fix the failing spec");
    assert.equal(isPaneIdleForNudge(codexDraft), false);
    assert.equal(hasUserDraftInPane(codexDraft), true);

    // 2b. ANSI SGR dim placeholder/ghost suggestions (from `tmux capture-pane -p -e`)
    assert.equal(stripAnsi("\x1b[39m❯\u00a0\x1b[2mTry \"how do I log an error?\"\x1b[0m"), '❯\u00a0Try "how do I log an error?"');
    assert.equal(stripDimAnsi("\x1b[39m❯\u00a0\x1b[2mTry \"how do I log an error?\"\x1b[0m"), "❯\u00a0");

    const claudeDimGhost = [
      "\x1b[38;5;244m────────────────────────────────────────── fix/hook-driven-wake ─",
      '\x1b[39m❯\u00a0\x1b[2mTry "how do I log an error?"\x1b[0m',
      "\x1b[38;5;244m─────────────────────────────────────────────────────────────────",
      "\x1b[39m  5h:0% | Opus 5.5 · high | ⎇ fix/hook-driven-wake",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(claudeDimGhost), true);
    assert.equal(isPaneSafeForHookIdleNudge(claudeDimGhost), true);
    assert.equal(hasUserDraftInPane(claudeDimGhost), false);

    // User-typed text followed by inline dim autocomplete must still block as a user draft
    const claudeTypedWithGhost = claudeDimGhost.replace(
      '\x1b[39m❯\u00a0\x1b[2mTry "how do I log an error?"\x1b[0m',
      "\x1b[39m❯\u00a0fix the \x1b[2mfailing test\x1b[0m"
    );
    assert.equal(isPaneIdleForNudge(claudeTypedWithGhost), false);
    assert.equal(hasUserDraftInPane(claudeTypedWithGhost), true);

    // Codex arbitrary dim placeholder text (no hardcoded string needed when -e is present)
    const codexDimGhost = [
      "\x1b[1m›\x1b[0m\x1b[48;2;42;67;76m \x1b[2mSummarize recent commits\x1b[0m\x1b[48;2;42;67;76m",
      "\x1b[49m  GPT-6.3-Astra · Context 40% left",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(codexDimGhost), true);
    assert.equal(hasUserDraftInPane(codexDimGhost), false);

    // Dim busy indicator ("esc to interrupt" rendered in \x1b[2m) must STILL be detected as busy
    const dimBusyIndicator = [
      "\x1b[38;5;244m────────────────────────────────────────── fix/hook-driven-wake ─",
      '\x1b[39m❯\u00a0\x1b[2mTry "anything"\x1b[0m',
      "\x1b[38;5;244m─────────────────────────────────────────────────────────────────",
      "\x1b[2m  Working… (esc to interrupt)\x1b[0m",
    ].join("\n");
    assert.equal(isPaneIdleForNudge(dimBusyIndicator), false);
    assert.equal(isPaneSafeForHookIdleNudge(dimBusyIndicator), false);

    // 3. Hook-driven attention state in nudgeIdleTmuxPane
    let tmuxInvoked = 0;
    const countingRunner = (paneText) => (_cmd, args) => {
      tmuxInvoked++;
      if (args[0] === "display-message") return { status: 0, stdout: "0\n", stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, stdout: paneText, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };

    // attention=blocked short-circuits before touching tmux
    tmuxInvoked = 0;
    const blockedWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner(labeledClaudeIdle),
      attention: "blocked",
    });
    assert.equal(blockedWake.nudged, false);
    assert.equal(blockedWake.reason, "blocked_on_prompt");
    assert.equal(tmuxInvoked, 0);

    const blockedInterrupt = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner(labeledClaudeBusy),
      attention: "blocked",
      allowInterrupt: true,
    });
    assert.equal(blockedInterrupt.nudged, false);
    assert.equal(blockedInterrupt.reason, "unsafe_to_interrupt");
    assert.equal(tmuxInvoked, 0);

    // Fresh attention=working short-circuits without scraping tmux
    const nowMs = Date.now();
    tmuxInvoked = 0;
    const workingWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner(labeledClaudeIdle),
      attention: "working",
      attentionAt: nowMs - 2000,
      now: nowMs,
    });
    assert.equal(workingWake.nudged, false);
    assert.equal(workingWake.reason, "busy_or_active");
    assert.equal(tmuxInvoked, 0);

    // Stale attention=working (>15s, e.g. Escape-aborted turn) recovers when pane visibly idle
    const staleWorkingWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner(labeledClaudeIdle),
      attention: "working",
      attentionAt: nowMs - 30_000,
      now: nowMs,
    });
    assert.equal(staleWorkingWake.nudged, true);
    assert.equal(staleWorkingWake.reason, "tmux_nudged");

    // Hook-confirmed idle/done fails closed on an unrecognized prompt unless the live pane
    // is positively verified as running the target agent (never types into a reused shell/TUI).
    const redesignedTui = [
      "All tests passed.",
      "╭──────────────────────────────────╮",
      "│ Ask anything...                  │",
      "╰──────────────────────────────────╯",
      "status: ready",
    ].join("\n");
    assert.equal(isPaneSafeForHookIdleNudge(redesignedTui), false, "must fail closed without pane verification");
    assert.equal(isPaneSafeForHookIdleNudge(redesignedTui, { paneVerified: true }), true);

    const paneMetaRunner = ({ paneText, displayOut, psOut = "" }) => (cmd, args) => {
      if (cmd === "ps") return { status: 0, stdout: psOut, stderr: "" };
      if (args[0] === "display-message") return { status: 0, stdout: displayOut, stderr: "" };
      if (args[0] === "capture-pane") return { status: 0, stdout: paneText, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    };

    // Unverified pane (no command info / vim / reused zsh) refuses unrecognized prompt even with attention=done
    const unverifiedWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner(redesignedTui),
      attention: "done",
    });
    assert.equal(unverifiedWake.nudged, false);
    assert.equal(unverifiedWake.reason, "pane_not_agent");

    const vimPaneWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: redesignedTui, displayOut: "0\t0\tvim\t4000\n" }),
      attention: "idle",
      harness: "claude",
    });
    assert.equal(vimPaneWake.nudged, false);
    assert.equal(vimPaneWake.reason, "pane_not_agent");

    // Unrelated foreground TUI (vim/ssh) with a stale Codex/Claude prompt must also be rejected
    const vimStaleCodexWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({
        paneText: "› Ask Codex to do anything\ngpt-5.4 · 90% left\n",
        displayOut: "0\t0\tvim\t4000\n",
      }),
      attention: "idle",
      harness: "codex",
    });
    assert.equal(vimStaleCodexWake.nudged, false);
    assert.equal(vimStaleCodexWake.reason, "pane_not_agent");

    const sshStaleClaudeWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: labeledClaudeIdle, displayOut: "0\t0\tssh\t4000\n" }),
      attention: "done",
      harness: "claude",
    });
    assert.equal(sshStaleClaudeWake.nudged, false);
    assert.equal(sshStaleClaudeWake.reason, "pane_not_agent");

    // Reused shell or dead pane refuses nudge even if an old agent prompt remains in scrollback
    const reusedShellWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: labeledClaudeIdle, displayOut: "0\t0\tzsh\t4000\n" }),
      attention: "idle",
      harness: "claude",
      pid: 4100,
    });
    assert.equal(reusedShellWake.nudged, false);
    assert.equal(reusedShellWake.reason, "pane_not_agent");

    // Ctrl-Z'd agent (stopped `T` state under zsh) is NOT verified and must be refused
    const ctrlZPs = [
      "4000 100 Ss+ zsh",
      "4050 4000 T /Users/dev/.local/bin/claude",
      "4100 4050 S node",
    ].join("\n");
    const ctrlZWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: labeledClaudeIdle, displayOut: "0\t0\tzsh\t4000\n", psOut: ctrlZPs }),
      attention: "done",
      harness: "claude",
      pid: 4100,
    });
    assert.equal(ctrlZWake.nudged, false);
    assert.equal(ctrlZWake.reason, "pane_not_agent");

    // Ancestry fallback must verify the foreground process matches `harness` — rejecting
    // orphaned MCP wrappers, reused PIDs (e.g. vim), wrong harnesses, and unrelated scripts.
    const orphanedMcpPs = [
      "4000 100 Ss+ zsh",
      "4050 4000 S+ node /path/to/wrapper.mjs",
      "4100 4050 S+ node /path/to/x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    const orphanedMcpWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: labeledClaudeIdle, displayOut: "0\t0\tzsh\t4000\n", psOut: orphanedMcpPs }),
      attention: "idle",
      harness: "claude",
      pid: 4100,
    });
    assert.equal(orphanedMcpWake.nudged, false);
    assert.equal(orphanedMcpWake.reason, "pane_not_agent");

    const reusedPidVimPs = [
      "4000 100 Ss+ zsh",
      "4100 4000 S+ vim /Users/dev/.local/bin/claude",
    ].join("\n");
    assert.equal(
      isPaneVerifiedForAgent({
        harness: "claude",
        pid: 4100,
        paneCommand: "zsh",
        panePid: 4000,
        runner: paneMetaRunner({ paneText: "", displayOut: "", psOut: reusedPidVimPs }),
      }),
      false
    );

    const wrongHarnessPs = [
      "4000 100 Ss+ zsh",
      "4050 4000 S+ /opt/homebrew/bin/codex",
      "4100 4050 S+ node /path/to/x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    assert.equal(
      isPaneVerifiedForAgent({
        harness: "claude",
        pid: 4100,
        paneCommand: "zsh",
        panePid: 4000,
        runner: paneMetaRunner({ paneText: "", displayOut: "", psOut: wrongHarnessPs }),
      }),
      false
    );

    const unrelatedNodeArgPs = [
      "4000 100 Ss+ zsh",
      "4050 4000 S+ node server.js --claude",
      "4100 4050 S+ node /path/to/x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    assert.equal(
      isPaneVerifiedForAgent({
        harness: "claude",
        pid: 4100,
        paneCommand: "node",
        panePid: 4000,
        runner: paneMetaRunner({ paneText: "", displayOut: "", psOut: unrelatedNodeArgPs }),
      }),
      false
    );

    // Runtime-wrapped matching harness (`node .../codex` or npm `@anthropic-ai/claude-code/cli.js`) verifies
    const nodeCodexPs = [
      "4000 100 Ss+ zsh",
      "4050 4000 S+ node /opt/homebrew/bin/codex --model o3",
      "4100 4050 S+ node /path/to/x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    assert.equal(
      isPaneVerifiedForAgent({
        harness: "codex",
        pid: 4100,
        paneCommand: "node",
        panePid: 4000,
        runner: paneMetaRunner({ paneText: "", displayOut: "", psOut: nodeCodexPs }),
      }),
      true
    );

    const npmClaudePs = [
      "4000 100 Ss+ zsh",
      "4050 4000 S+ /opt/homebrew/bin/node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/cli.js",
      "4100 4050 S+ node /path/to/x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    assert.equal(
      isPaneVerifiedForAgent({
        harness: "claude",
        pid: 4100,
        paneCommand: "node",
        panePid: 4000,
        runner: paneMetaRunner({ paneText: "", displayOut: "", psOut: npmClaudePs }),
      }),
      true
    );

    const deadPaneWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: labeledClaudeIdle, displayOut: "0\t1\tzsh\t4000\n" }),
      attention: "idle",
      harness: "claude",
    });
    assert.equal(deadPaneWake.nudged, false);
    assert.equal(deadPaneWake.reason, "pane_dead");

    // Verified live agent pane (native semver binary or foreground wrapped child) allows redesignedTui wake
    assert.equal(isPaneVerifiedForAgent({ harness: "claude", paneCommand: "2.1.353" }), true);
    assert.equal(isPaneVerifiedForAgent({ harness: "agy", paneCommand: "antigravity" }), true);
    assert.equal(isPaneVerifiedForAgent({ harness: "codex", paneCommand: "codex" }), true);
    assert.equal(isPaneVerifiedForAgent({ harness: "claude", paneCommand: "zsh" }), false);

    const hookIdleWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: redesignedTui, displayOut: "0\t0\t2.1.353\t4000\n" }),
      attention: "done",
      harness: "claude",
    });
    assert.equal(hookIdleWake.nudged, true);
    assert.equal(hookIdleWake.reason, "tmux_nudged");

    // Wrapper-launched Claude (`zsh -c claude` / `bun`) verifies via live foreground (`S+`) ancestry
    const wrappedPs = [
      "4000 100 Ss+ zsh",
      "4050 4000 S+ /Users/dev/.local/bin/claude",
      "4100 4050 S+ node",
    ].join("\n");
    const wrappedWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: redesignedTui, displayOut: "0\t0\tzsh\t4000\n", psOut: wrappedPs }),
      attention: "done",
      harness: "claude",
      pid: 4100,
    });
    assert.equal(wrappedWake.nudged, true);
    assert.equal(wrappedWake.reason, "tmux_nudged");

    // Unrelated foreground TUI (e.g. vim opened via $EDITOR) is rejected even when Claude is in ancestry
    const editorInClaudeWake = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: paneMetaRunner({ paneText: labeledClaudeIdle, displayOut: "0\t0\tvim\t4000\n", psOut: wrappedPs }),
      attention: "idle",
      harness: "claude",
      pid: 4100,
    });
    assert.equal(editorInClaudeWake.nudged, false);
    assert.equal(editorInClaudeWake.reason, "pane_not_agent");

    // Hook-confirmed idle still respects safety guards (user typing, modal, active spinner)
    const hookIdleTyping = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner(labeledClaudeTyping),
      attention: "idle",
    });
    assert.equal(hookIdleTyping.nudged, false);
    assert.equal(hookIdleTyping.reason, "user_typing");

    const hookIdleModal = nudgeIdleTmuxPane("dev:@1.%50", "Check x-harness inbox", {
      runner: countingRunner("Do you want to proceed?\n1. Yes  2. No\nEnter to select\n"),
      attention: "idle",
    });
    assert.equal(hookIdleModal.nudged, false);
    assert.equal(hookIdleModal.reason, "blocked_on_prompt");

    // 4. computeSendNextHint surfaces actionable wake reasons
    assert.match(
      computeSendNextHint({ to: "codex-app", wakeStatus: "no_tmux", recipientOnline: true, deliverMode: "wake_idle" }),
      /auto-wake terminal.*watch --name codex-app/i
    );
    assert.match(
      computeSendNextHint({ to: "claude-api", wakeStatus: "blocked_on_prompt", recipientOnline: true, deliverMode: "wake_idle" }),
      /human prompt\/approval/i
    );
    assert.match(
      computeSendNextHint({ to: "claude-api", wakeStatus: "user_typing", recipientOnline: true, deliverMode: "wake_idle" }),
      /currently typing/i
    );
    assert.match(
      computeSendNextHint({ to: "claude-api", wakeStatus: "pane_not_agent", recipientOnline: true, deliverMode: "wake_idle" }),
      /does not appear to be running the agent foreground session/i
    );
    assert.match(
      computeSendNextHint({ to: "claude-api", wakeStatus: "vscode_no_ext", recipientOnline: true, deliverMode: "wake_idle" }),
      /VS Code terminal.*x-harness init/i
    );
    assert.match(
      computeSendNextHint({ to: "claude-api", wakeStatus: "iterm2_nudged", recipientOnline: true, deliverMode: "wake_idle" }),
      /woken automatically/i
    );

    // 5. Codex hooks.json install/uninstall uses real `hooks: { SessionStart, UserPromptSubmit, Stop }` schema
    const codexHome = mkdtempSync(join(tmpdir(), "xh-codex-hooks-"));
    try {
      mkdirSync(join(codexHome, ".codex"), { recursive: true });
      const hooksPath = join(codexHome, ".codex", "hooks.json");
      writeFileSync(
        hooksPath,
        JSON.stringify(
          {
            hooks: {
              SessionStart: [{ matcher: "", hooks: [{ type: "command", command: "gh-axi", timeout: 10 }] }],
            },
            session_start: [
              { type: "command", command: "node /old/x-harness.mjs hook --harness codex --event session_start", timeout: 5 },
            ],
          },
          null,
          2
        )
      );
      const initRes = spawnSync(RUNTIME, [BIN, "init", "--only", "codex", "--no-skill", "--no-bin"], {
        encoding: "utf8",
        env: { ...process.env, HOME: codexHome },
      });
      assert.equal(initRes.status, 0, initRes.stderr);
      const installed = JSON.parse(readFileSync(hooksPath, "utf8"));
      assert.equal(installed.session_start, undefined, "legacy top-level x-harness session_start should be removed");
      assert.ok(installed.hooks?.SessionStart?.some((g) => g.hooks?.some((h) => h.command === "gh-axi")), "preserve third-party hook");
      for (const ev of ["SessionStart", "UserPromptSubmit", "Stop"]) {
        assert.ok(
          installed.hooks?.[ev]?.some((g) => g.hooks?.some((h) => h.command.includes(`--harness codex --event ${ev}`))),
          `Codex hooks.${ev} must be installed`
        );
      }
      const uninstRes = spawnSync(RUNTIME, [BIN, "uninstall", "--only", "codex", "--no-skill", "--no-bin"], {
        encoding: "utf8",
        env: { ...process.env, HOME: codexHome },
      });
      assert.equal(uninstRes.status, 0, uninstRes.stderr);
      const afterUninst = JSON.parse(readFileSync(hooksPath, "utf8"));
      assert.ok(afterUninst.hooks?.SessionStart?.some((g) => g.hooks?.some((h) => h.command === "gh-axi")));
      assert.equal(afterUninst.hooks?.UserPromptSubmit, undefined);
      assert.equal(afterUninst.hooks?.Stop, undefined);
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }

    // 6. Codex & Agy hooks record attention in SQLite, emit Codex Stop block JSON, and backfill tmux_target
    const codexCwd = mkdtempSync(join(tmpdir(), "xh-codex-cwd-"));
    const hookDb = await openDatabase(DB_PATH);
    try {
      const codexSess = createInboxSession(hookDb, {
        harness: "codex",
        name: "codex-hook-test",
        cwd: codexCwd,
        tmuxTarget: null,
      });
      const readAgentRow = () =>
        hookDb.get("SELECT attention, tmux_target FROM agents WHERE name = ?", "codex-hook-test");

      // SessionStart sets attention=idle (unambiguous single-cwd fallback, no --name needed)
      const csStart = await runHookCmd(
        ["--harness", "codex", "--event", "SessionStart", "--no-memory", "--no-handoff"],
        { hook_event_name: "SessionStart", cwd: codexCwd }
      );
      assert.equal(csStart.code, 0);
      assert.equal(readAgentRow().attention, "idle");

      // UserPromptSubmit sets attention=working and surfaces unread as hookSpecificOutput JSON
      const helper = createInboxSession(hookDb, { harness: "claude", name: "claude-helper-send", cwd: codexCwd });
      await helper.sendMessage({ to: "codex-hook-test", body: "First ping for codex", deliverMode: "passive" });
      const csPrompt = await runHookCmd(
        ["--harness", "codex", "--event", "UserPromptSubmit"],
        { hook_event_name: "UserPromptSubmit", cwd: codexCwd }
      );
      assert.equal(csPrompt.code, 0);
      assert.equal(csPrompt.data?.hookSpecificOutput?.hookEventName, "UserPromptSubmit");
      assert.ok(csPrompt.data?.hookSpecificOutput?.additionalContext?.includes("First ping for codex"));
      assert.equal(readAgentRow().attention, "working");

      // New unread message arriving mid-turn triggers Codex Stop JSON block and keeps attention=working
      await helper.sendMessage({ to: "codex-hook-test", body: "Mid-turn urgent ping", deliverMode: "passive" });
      const csStopBlock = await runHookCmd(
        ["--harness", "codex", "--event", "Stop"],
        { hook_event_name: "Stop", cwd: codexCwd, stop_hook_active: false }
      );
      assert.equal(csStopBlock.code, 0);
      assert.equal(csStopBlock.data?.decision, "block");
      assert.ok(csStopBlock.data?.reason?.includes("Mid-turn urgent ping"));
      assert.equal(readAgentRow().attention, "working");

      // Loop-guarded Stop (stop_hook_active=true) emits nothing and marks attention=idle
      const csStopLoop = await runHookCmd(
        ["--harness", "codex", "--event", "Stop"],
        { hook_event_name: "Stop", cwd: codexCwd, stop_hook_active: true }
      );
      assert.equal(csStopLoop.code, 0);
      assert.equal(csStopLoop.raw.trim(), "");
      assert.equal(readAgentRow().attention, "idle");

      // Agy hooks record attention across PreInvocation -> Stop (and continuationActive loop guard)
      createInboxSession(hookDb, { harness: "agy", name: "agy-attn-test", cwd: codexCwd, tmuxTarget: null });
      const readAgyAttn = () => hookDb.get("SELECT attention FROM agents WHERE name = ?", "agy-attn-test")?.attention;
      await runHookCmd(["--harness", "agy", "--event", "PreInvocation", "--name", "agy-attn-test"], {
        hookEventName: "PreInvocation",
        cwd: codexCwd,
        invocationNum: 1,
      });
      assert.equal(readAgyAttn(), "working");
      await runHookCmd(["--harness", "agy", "--event", "Stop", "--name", "agy-attn-test"], {
        hookEventName: "Stop",
        cwd: codexCwd,
        continuationActive: true,
      });
      assert.equal(readAgyAttn(), "idle");

      // Backfill tmux_target when Codex hook runs inside tmux, and verify registerSelf preserves it
      const tmuxOk = spawnSync("tmux", ["-V"], { encoding: "utf8" }).status === 0;
      if (tmuxOk) {
        const sock = `xh-codex-backfill-${process.pid}`;
        const tm = (...args) => spawnSync("tmux", ["-L", sock, "-f", "/dev/null", ...args], { encoding: "utf8" });
        try {
          assert.equal(tm("new-session", "-d", "-s", "cx", "sleep 300").status, 0);
          const [socketPath, paneId] = tm("display-message", "-p", "-t", "cx", "#{socket_path}\t#{pane_id}")
            .stdout.trim()
            .split("\t");
          const csBackfill = await runHookCmd(
            ["--harness", "codex", "--event", "UserPromptSubmit"],
            { hook_event_name: "UserPromptSubmit", cwd: codexCwd },
            { TMUX: `${socketPath},1,0`, TMUX_PANE: paneId }
          );
          assert.equal(csBackfill.code, 0);
          const filledTarget = readAgentRow().tmux_target;
          assert.ok(filledTarget && filledTarget.endsWith(`.${paneId}`), `expected tmux_target ending in .${paneId}, got ${filledTarget}`);
          // Re-registering via inbox_register must preserve the hook-backfilled tmux_target
          codexSess.registerSelf("codex-hook-test", "renamed summary");
          assert.equal(readAgentRow().tmux_target, filledTarget);
        } finally {
          tm("kill-server");
        }
      }
    } finally {
      hookDb.close();
      rmSync(codexCwd, { recursive: true, force: true });
    }
    // 7. findUniqueTmuxPaneForHarness discovers an unambiguous Codex tmux pane without $TMUX
    {
      const paneDir = mkdtempSync(join(tmpdir(), "xh-codex-pane-"));
      try {
        const singlePaneRunner = () => ({
          status: 0,
          stdout: [
            `dev:@1.%10\tclaude\t${paneDir}`,
            `dev:@1.%11\tcodex\t${paneDir}`,
            "dev:@2.%20\tcodex\t/tmp/other-project",
          ].join("\n"),
        });
        assert.equal(
          findUniqueTmuxPaneForHarness({ harness: "codex", cwd: paneDir, runner: singlePaneRunner }),
          "dev:@1.%11"
        );
        // Ambiguous: two codex panes in the same cwd -> returns null
        const dupPaneRunner = () => ({
          status: 0,
          stdout: [
            `dev:@1.%11\tcodex\t${paneDir}`,
            `dev:@1.%12\tcodex\t${paneDir}`,
          ].join("\n"),
        });
        assert.equal(
          findUniqueTmuxPaneForHarness({ harness: "codex", cwd: paneDir, runner: dupPaneRunner }),
          null
        );
        // Non-codex harness returns null
        assert.equal(
          findUniqueTmuxPaneForHarness({ harness: "claude", cwd: paneDir, runner: singlePaneRunner }),
          null
        );
      } finally {
        rmSync(paneDir, { recursive: true, force: true });
      }
    }
    // 8. findTmuxPaneByPid walks PID ancestry to find an exact pane even when pane_current_command=zsh
    {
      const pidTreeRunner = (cmd) => {
        if (cmd === "tmux") {
          return {
            status: 0,
            stdout: [
              "dev:@1257.%2009\tzsh\t59570",
              "dev:@219.%1653\tcodex\t48162",
              "dev:@1.%99\tvim\t77000",
            ].join("\n"),
          };
        }
        if (cmd === "ps") {
          return {
            status: 0,
            stdout: [
              "59570 4128 Ss+ zsh",
              "60689 59570 S+ /opt/codex/bin/codex --model gpt-6.3-astra",
              "69963 60689 S /usr/local/bin/node /Users/ramin/Work/x-harness/bin/x-harness.mjs serve",
              "48162 4128 Ss+ /opt/codex/bin/codex --model gpt-6.3-astra",
              "58822 48162 S /usr/local/bin/node /Users/ramin/Work/x-harness/bin/x-harness.mjs serve",
              "77000 4128 Ss+ vim",
              "77001 77000 S+ /opt/codex/bin/codex",
              "77002 77001 S /usr/local/bin/node /Users/ramin/Work/x-harness/bin/x-harness.mjs serve",
              "88001 59570 T /opt/codex/bin/codex --stopped",
              "88002 88001 S /usr/local/bin/node /Users/ramin/Work/x-harness/bin/x-harness.mjs serve",
              "99001 1 S /opt/codex/bin/codex --detached",
              "99002 99001 S /usr/local/bin/node /Users/ramin/Work/x-harness/bin/x-harness.mjs serve",
            ].join("\n"),
          };
        }
        return { status: 1, stdout: "" };
      };
      // MCP server -> foreground codex -> zsh pane_pid: resolves exact pane
      assert.equal(findTmuxPaneByPid({ harness: "codex", pid: 69963, runner: pidTreeRunner }), "dev:@1257.%2009");
      // MCP server -> codex running directly as pane_pid: resolves exact pane
      assert.equal(findTmuxPaneByPid({ harness: "codex", pid: 58822, runner: pidTreeRunner }), "dev:@219.%1653");
      // Wrong harness does not match codex foreground process
      assert.equal(findTmuxPaneByPid({ harness: "claude", pid: 69963, runner: pidTreeRunner }), null);
      // Unrelated TUI (vim) is rejected
      assert.equal(findTmuxPaneByPid({ harness: "codex", pid: 77002, runner: pidTreeRunner }), null);
      // Ctrl-Z stopped codex under zsh is rejected
      assert.equal(findTmuxPaneByPid({ harness: "codex", pid: 88002, runner: pidTreeRunner }), null);
      // Detached process (parent PID 1, not under any tmux pane) returns null
      assert.equal(findTmuxPaneByPid({ harness: "codex", pid: 99002, runner: pidTreeRunner }), null);
      // Respects X_HARNESS_NO_TMUX_DISCOVERY=1
      const prevNoTmux = process.env.X_HARNESS_NO_TMUX_DISCOVERY;
      process.env.X_HARNESS_NO_TMUX_DISCOVERY = "1";
      try {
        assert.equal(findTmuxPaneByPid({ harness: "codex", pid: 69963, runner: pidTreeRunner }), null);
      } finally {
        if (prevNoTmux === undefined) delete process.env.X_HARNESS_NO_TMUX_DISCOVERY;
        else process.env.X_HARNESS_NO_TMUX_DISCOVERY = prevNoTmux;
      }
    }
  }

  // Non-tmux native terminal auto-wake: iTerm2, Ghostty, Terminal.app, VS Code
  {
    // 1. Target parsing & TTY/shell-PID ancestry detection
    assert.deepEqual(parseTerminalTarget("iterm2:ABC-123|/dev/ttys004"), {
      kind: "iterm2",
      id: "ABC-123",
      tty: "/dev/ttys004",
      shellPid: null,
      raw: "iterm2:ABC-123|/dev/ttys004",
    });
    assert.deepEqual(parseTerminalTarget("ghostty:term-99|/dev/ttys005"), {
      kind: "ghostty",
      id: "term-99",
      tty: "/dev/ttys005",
      shellPid: null,
      raw: "ghostty:term-99|/dev/ttys005",
    });
    assert.deepEqual(parseTerminalTarget("terminal:/dev/ttys006"), {
      kind: "terminal",
      id: "/dev/ttys006",
      tty: "/dev/ttys006",
      shellPid: null,
      raw: "terminal:/dev/ttys006",
    });
    assert.deepEqual(parseTerminalTarget("vscode:4200|/dev/ttys007"), {
      kind: "vscode",
      id: "4200",
      tty: "/dev/ttys007",
      shellPid: 4200,
      raw: "vscode:4200|/dev/ttys007",
    });
    assert.equal(parseTerminalTarget("bogus:foo"), null);
    assert.equal(terminalKindLabel("ghostty:term-99|/dev/ttys005"), "ghostty");

    const psTreeRunner = () => ({
      status: 0,
      stdout: [
        "100 1 ??",
        "4200 100 ttys007",
        "4250 4200 ttys007",
        "4300 4250 ttys007",
      ].join("\n"),
    });
    assert.deepEqual(detectControllingTtyAndShellPid({ pid: 4300, runner: psTreeRunner }), {
      tty: "/dev/ttys007",
      shellPid: 4200,
    });

    // 2. detectTerminalTarget per terminal environment
    assert.equal(
      detectTerminalTarget({ env: { TMUX: "/tmp/tmux,1,0", ITERM_SESSION_ID: "w0t0p0:GUID-1" }, pid: 4300, platform: "darwin", runner: psTreeRunner }),
      null,
      "must yield to tmux when $TMUX is set"
    );
    assert.equal(
      detectTerminalTarget({ env: { ITERM_SESSION_ID: "w0t0p0:GUID-1", TERM_PROGRAM: "iTerm.app" }, pid: 4300, platform: "darwin", runner: psTreeRunner }),
      "iterm2:GUID-1|/dev/ttys007"
    );
    assert.equal(
      detectTerminalTarget({ env: { TERM_PROGRAM: "vscode" }, pid: 4300, platform: "darwin", runner: psTreeRunner }),
      "vscode:4200|/dev/ttys007"
    );
    assert.equal(
      detectTerminalTarget({ env: { TERM_PROGRAM: "Apple_Terminal", TERM_SESSION_ID: "S1" }, pid: 4300, platform: "darwin", runner: psTreeRunner }),
      "terminal:/dev/ttys007"
    );
    const ghosttyDetectRunner = (cmd) =>
      cmd === "osascript" ? { status: 0, stdout: "GHOST-TERM-7\n" } : psTreeRunner();
    assert.equal(
      detectTerminalTarget({ env: { TERM_PROGRAM: "ghostty" }, cwd: "/tmp/proj", pid: 4300, platform: "darwin", runner: ghosttyDetectRunner }),
      "ghostty:GHOST-TERM-7|/dev/ttys007"
    );

    // 3. TTY foreground agent verification (`ps -t <tty>`)
    const fgClaudePs = [
      "4200 100 Ss -zsh",
      "4250 4200 S+ /Users/dev/.local/bin/claude",
      "4300 4250 S+ /usr/local/bin/node /x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    const ctrlZClaudePs = [
      "4200 100 Ss+ -zsh",
      "4250 4200 T /Users/dev/.local/bin/claude",
      "4300 4250 S /usr/local/bin/node /x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    const vimTtyPs = [
      "4200 100 Ss -zsh",
      "4250 4200 S+ /usr/bin/vim README.md",
    ].join("\n");
    const fgCodexPs = [
      "4200 100 Ss -zsh",
      "4250 4200 S+ codex",
    ].join("\n");

    assert.equal(isTtyVerifiedForAgent({ harness: "claude", pid: 4300, tty: "/dev/ttys007", runner: () => ({ status: 0, stdout: fgClaudePs }) }), true);
    assert.equal(isTtyVerifiedForAgent({ harness: "claude", pid: 4300, tty: "/dev/ttys007", runner: () => ({ status: 0, stdout: ctrlZClaudePs }) }), false);
    assert.equal(isTtyVerifiedForAgent({ harness: "claude", pid: 4300, tty: "/dev/ttys007", runner: () => ({ status: 0, stdout: vimTtyPs }) }), false);
    assert.equal(isTtyVerifiedForAgent({ harness: "codex", pid: 99999, tty: "/dev/ttys007", runner: () => ({ status: 0, stdout: fgCodexPs }) }), true);
    assert.equal(isTtyVerifiedForAgent({ harness: "claude", pid: 4300, tty: "/dev/ttys007", runner: () => ({ status: 0, stdout: fgCodexPs }) }), false);

    // 4. iTerm2 nudge: happy path, blocked/working gate, non-agent TTY, and user draft
    const idleClaudeScreen = "────────────────────────────────────────── main ─\n❯\u00a0\n─────────────────────────────────────────────────\n  CTX 10%";
    const itermCalls = [];
    const itermOkRunner = (cmd, args) => {
      itermCalls.push([cmd, ...args]);
      if (cmd === "ps") return { status: 0, stdout: fgClaudePs };
      if (cmd === "osascript" && args[1]?.includes("ASCII character 30")) {
        return { status: 0, stdout: `/dev/ttys007\x1e${idleClaudeScreen}` };
      }
      if (cmd === "osascript") return { status: 0, stdout: "OK\n" };
      return { status: 1, stdout: "" };
    };
    const itermWake = nudgeTerminalTarget({
      terminalTarget: "iterm2:GUID-1|/dev/ttys007",
      nudgeText: "Check x-harness inbox",
      attention: "done",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: itermOkRunner,
    });
    assert.equal(itermWake.nudged, true);
    assert.equal(itermWake.reason, "iterm2_nudged");
    assert.equal(itermCalls.some((c) => c[0] === "osascript" && c.includes("GUID-1") && c.includes("Check x-harness inbox")), true);

    // Blocked attention short-circuits before calling osascript or ps
    itermCalls.length = 0;
    const itermBlocked = nudgeTerminalTarget({
      terminalTarget: "iterm2:GUID-1|/dev/ttys007",
      attention: "blocked",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: itermOkRunner,
    });
    assert.equal(itermBlocked.nudged, false);
    assert.equal(itermBlocked.reason, "blocked_on_prompt");
    assert.equal(itermCalls.length, 0);

    // iTerm2 with Ctrl-Z'd shell on TTY rejects nudge
    const itermShellWake = nudgeTerminalTarget({
      terminalTarget: "iterm2:GUID-1|/dev/ttys007",
      attention: "idle",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: (cmd, args) =>
        cmd === "ps" ? { status: 0, stdout: ctrlZClaudePs } : itermOkRunner(cmd, args),
    });
    assert.equal(itermShellWake.nudged, false);
    assert.equal(itermShellWake.reason, "pane_not_agent");

    // iTerm2 with user draft text refuses nudge
    const itermDraftWake = nudgeTerminalTarget({
      terminalTarget: "iterm2:GUID-1|/dev/ttys007",
      attention: "idle",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: (cmd, args) => {
        if (cmd === "ps") return { status: 0, stdout: fgClaudePs };
        return { status: 0, stdout: "/dev/ttys007\x1e────────────────────\n❯ wait a sec\n────────────────────\n" };
      },
    });
    assert.equal(itermDraftWake.nudged, false);
    assert.equal(itermDraftWake.reason, "user_typing");

    // 5. macOS Terminal.app nudge: happy path & modal rejection
    const termAppRunner = (cmd, args) => {
      if (cmd === "ps") return { status: 0, stdout: fgClaudePs };
      if (cmd === "osascript" && args[1]?.includes("contents of t")) {
        return { status: 0, stdout: idleClaudeScreen };
      }
      if (cmd === "osascript" && args[1]?.includes("do script")) {
        return { status: 0, stdout: "OK\n" };
      }
      return { status: 1, stdout: "" };
    };
    const termAppWake = nudgeTerminalTarget({
      terminalTarget: "terminal:/dev/ttys007",
      attention: "idle",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: termAppRunner,
    });
    assert.equal(termAppWake.nudged, true);
    assert.equal(termAppWake.reason, "terminal_nudged");

    const termAppModal = nudgeTerminalTarget({
      terminalTarget: "terminal:/dev/ttys007",
      attention: "idle",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: (cmd) =>
        cmd === "ps"
          ? { status: 0, stdout: fgClaudePs }
          : { status: 0, stdout: "Do you want to proceed?\n1. Yes  2. No\nEnter to select\n" },
    });
    assert.equal(termAppModal.nudged, false);
    assert.equal(termAppModal.reason, "blocked_on_prompt");

    // 6. Ghostty nudge: requires hook-confirmed idle/done AND verified TTY
    const ghosttyRunner = (cmd) =>
      cmd === "ps" ? { status: 0, stdout: fgClaudePs } : { status: 0, stdout: "OK\n" };
    assert.equal(
      nudgeTerminalTarget({
        terminalTarget: "ghostty:GHOST-TERM-7|/dev/ttys007",
        attention: null,
        harness: "claude",
        pid: 4300,
        platform: "darwin",
        runner: ghosttyRunner,
      }).reason,
      "busy_or_active",
      "Ghostty must require hook-confirmed idle/done"
    );
    assert.equal(
      nudgeTerminalTarget({
        terminalTarget: "ghostty:GHOST-TERM-7|/dev/ttys007",
        attention: "idle",
        harness: "claude",
        pid: 4300,
        platform: "darwin",
        runner: (cmd) => (cmd === "ps" ? { status: 0, stdout: vimTtyPs } : { status: 0, stdout: "OK\n" }),
      }).reason,
      "pane_not_agent"
    );
    const ghosttyOk = nudgeTerminalTarget({
      terminalTarget: "ghostty:GHOST-TERM-7|/dev/ttys007",
      attention: "done",
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: ghosttyRunner,
    });
    assert.equal(ghosttyOk.nudged, true);
    assert.equal(ghosttyOk.reason, "ghostty_nudged");

    // 7. VS Code integrated terminal wake queue (ack success, timeout without extension, and safety gates)
    const vsDataDir = mkdtempSync(join(tmpdir(), "xh-vscode-wake-"));
    try {
      // Must refuse without hook-confirmed idle/done
      assert.equal(
        nudgeTerminalTarget({
          terminalTarget: "vscode:4200|/dev/ttys007",
          attention: null,
          harness: "claude",
          pid: 4300,
          platform: "darwin",
          dataDir: vsDataDir,
          runner: () => ({ status: 0, stdout: fgClaudePs }),
          ackTimeoutMs: 100,
          ackPollMs: 20,
        }).reason,
        "busy_or_active"
      );

      // Timeout cleanly returns vscode_no_ext and cleans up queue files
      const vsNoExt = nudgeTerminalTarget({
        terminalTarget: "vscode:4200|/dev/ttys007",
        attention: "idle",
        harness: "claude",
        pid: 4300,
        platform: "darwin",
        dataDir: vsDataDir,
        runner: () => ({ status: 0, stdout: fgClaudePs }),
        ackTimeoutMs: 80,
        ackPollMs: 20,
      });
      assert.equal(vsNoExt.nudged, false);
      assert.equal(vsNoExt.reason, "vscode_no_ext");
      assert.deepEqual(readdirSync(resolveWakeQueueDir(vsDataDir)), []);

      // Simulated extension ack succeeds via a helper child process
      const ackWorker = spawn(
        RUNTIME,
        [
          "-e",
          `
          const fs = require("node:fs");
          const path = require("node:path");
          const q = ${JSON.stringify(resolveWakeQueueDir(vsDataDir))};
          const end = Date.now() + 3000;
          const tick = () => {
            try {
              for (const f of fs.readdirSync(q)) {
                if (!f.endsWith(".req.json")) continue;
                const req = JSON.parse(fs.readFileSync(path.join(q, f), "utf8"));
                if (req.shellPid === 4200 && req.text === "Check x-harness inbox") {
                  fs.writeFileSync(path.join(q, req.id + ".ack.json"), JSON.stringify({ ok: true, ackedAt: Date.now() }));
                  process.exit(0);
                }
              }
            } catch {}
            if (Date.now() < end) setTimeout(tick, 20);
            else process.exit(1);
          };
          tick();
        `,
        ],
        { stdio: "ignore" }
      );
      const vsAcked = nudgeTerminalTarget({
        terminalTarget: "vscode:4200|/dev/ttys007",
        attention: "done",
        harness: "claude",
        pid: 4300,
        platform: "darwin",
        dataDir: vsDataDir,
        runner: () => ({ status: 0, stdout: fgClaudePs }),
        ackTimeoutMs: 2000,
        ackPollMs: 25,
      });
      ackWorker.kill();
      assert.equal(vsAcked.nudged, true);
      assert.equal(vsAcked.reason, "vscode_nudged");
      assert.deepEqual(readdirSync(resolveWakeQueueDir(vsDataDir)), []);
    } finally {
      rmSync(vsDataDir, { recursive: true, force: true });
    }

    // 8. VS Code / Cursor wake extension installer & uninstaller
    const vsHome = mkdtempSync(join(tmpdir(), "xh-vscode-home-"));
    try {
      mkdirSync(join(vsHome, ".vscode"), { recursive: true });
      mkdirSync(join(vsHome, ".cursor"), { recursive: true });
      const installed = installVsCodeWakeExtension({ home: vsHome });
      assert.equal(installed.length, 2);
      for (const r of installed) {
        assert.ok(existsSync(join(r.dest, "package.json")));
        assert.ok(existsSync(join(r.dest, "extension.js")));
        assert.ok(existsSync(join(r.dest, ".x-harness-managed")));
      }
      const removed = uninstallVsCodeWakeExtension({ home: vsHome });
      assert.equal(removed.length, 2);
      for (const r of installed) {
        assert.equal(existsSync(r.dest), false);
      }
    } finally {
      rmSync(vsHome, { recursive: true, force: true });
    }

    // 9. terminal_target persists in SQLite and survives registerSelf renames
    const termDb = await openDatabase(DB_PATH);
    try {
      const s = createInboxSession(termDb, {
        harness: "claude",
        name: "claude-iterm-persist",
        tmuxTarget: null,
        terminalTarget: "iterm2:PERSIST-1|/dev/ttys009",
      });
      assert.equal(s.whoami().terminal_target, "iterm2:PERSIST-1|/dev/ttys009");
      s.registerSelf("claude-iterm-renamed", "updated summary");
      const row = termDb.get("SELECT terminal_target FROM agents WHERE name = ?", "claude-iterm-renamed");
      assert.equal(row?.terminal_target, "iterm2:PERSIST-1|/dev/ttys009");
      const listed = s.listAgents(false).find((a) => a.name === "claude-iterm-renamed");
      assert.equal(listed?.terminal_kind, "iterm2");
    } finally {
      termDb.close();
    }

    // 10. Plain-text ghost suggestions (iTerm2/Terminal.app have no ANSI dim codes) & trailing blank rows
    const freshItermClaude = [
      "──────────────────────────────────────────────────────────────────────────",
      '❯\u00a0Try "write a test for route.ts"',
      "──────────────────────────────────────────────────────────────────────────",
      "  Opus 5.5 · medium | ⎇ main ~/Work/x-harness",
      "  ⏵⏵ auto mode on (shift+tab to cycle)",
      ...Array(25).fill(""),
    ].join("\n");
    assert.equal(isPaneIdleForNudge(freshItermClaude), true);
    assert.equal(hasUserDraftInPane(freshItermClaude), false);

    // Real user draft starting with "Try" (not a quoted Claude ghost suggestion) must still block
    const realTryDraft = freshItermClaude.replace('❯\u00a0Try "write a test for route.ts"', "❯\u00a0Try fixing the auth bug");
    assert.equal(isPaneIdleForNudge(realTryDraft), false);
    assert.equal(hasUserDraftInPane(realTryDraft), true);

    // Fresh Claude session in iTerm2 with attention=null wakes cleanly via plain-text placeholder check
    const freshItermWake = nudgeTerminalTarget({
      terminalTarget: "iterm2:GUID-1|/dev/ttys007",
      attention: null,
      harness: "claude",
      pid: 4300,
      platform: "darwin",
      runner: (cmd, args) => {
        if (cmd === "ps") {
          assert.equal(args.includes("-ww"), true, "ps must pass -ww to prevent 80-col truncation");
          return { status: 0, stdout: fgClaudePs };
        }
        if (cmd === "osascript" && args[1]?.includes("ASCII character 30")) {
          return { status: 0, stdout: `/dev/ttys007\x1e${freshItermClaude}` };
        }
        return { status: 0, stdout: "OK\n" };
      },
    });
    assert.equal(freshItermWake.nudged, true);
    assert.equal(freshItermWake.reason, "iterm2_nudged");

    // Plain-text Codex rotating placeholders with trailing blank rows -> idle
    const codexRotatingPlaceholder = [
      "› Summarize recent commits",
      "",
      "  GPT-6.3-Astra · ~/Work/x-harness · main",
      ...Array(20).fill("   "),
    ].join("\n");
    assert.equal(isPaneIdleForNudge(codexRotatingPlaceholder), true);
    assert.equal(hasUserDraftInPane(codexRotatingPlaceholder), false);

    // Long Homebrew Cask agy binary path verifies cleanly when ps -ww returns untruncated args
    const fgAgyLongPs = [
      "24856 24855 S -zsh",
      "31105 24856 S+ /opt/homebrew/Caskroom/antigravity-cli/1.5.25,4542227695927296/antigravity",
      "31110 31105 S+ /Users/ramin/.nvm/versions/node/v26.11.1/bin/node /Users/ramin/Work/x-harness/bin/x-harness.mjs serve",
    ].join("\n");
    assert.equal(
      isTtyVerifiedForAgent({
        harness: "agy",
        pid: 31110,
        tty: "/dev/ttys000",
        runner: (cmd, args) => {
          assert.equal(cmd, "ps");
          assert.equal(args.includes("-ww"), true);
          return { status: 0, stdout: fgAgyLongPs };
        },
      }),
      true
    );

    // 11. Detached-daemon native terminal discovery (findUniqueTerminalTargetForHarness)
    const detDir = realpathSync(mkdtempSync(join(tmpdir(), "xh-det-term-")));
    try {
      const itermCodexPs = [
        "12867 1 ?? S /Applications/iTerm.app/Contents/MacOS/iTermServer",
        "32011 12867 ttys007 Ss /usr/bin/login -fpl ramin /Applications/iTerm.app/Contents/MacOS/ShellLauncher",
        "32017 32011 ttys007 S -zsh",
        "33004 32017 ttys007 S+ codex",
      ].join("\n");
      const lsofOne = `p33004\nfcwd\nn${detDir}\n`;
      const itermDetRunner = (cmd, args) => {
        if (cmd === "ps") return { status: 0, stdout: itermCodexPs };
        if (cmd === "lsof") return { status: 0, stdout: lsofOne };
        if (cmd === "osascript" && args[1]?.includes('application "iTerm2"')) {
          return { status: 0, stdout: "E8AAF8AD-C9F7-4176-A47F-1869C44D62A0\n" };
        }
        return { status: 1, stdout: "" };
      };
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: itermDetRunner,
        }),
        "iterm2:E8AAF8AD-C9F7-4176-A47F-1869C44D62A0|/dev/ttys007"
      );

      // Respects opt-out env flags
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: { X_HARNESS_NO_AUTO_WAKE: "1" },
          runner: itermDetRunner,
        }),
        null
      );
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: { X_HARNESS_NO_TERMINAL_DISCOVERY: "1" },
          runner: itermDetRunner,
        }),
        null
      );

      // VS Code / Cursor integrated terminal discovery (no osascript needed)
      const vscodeCodexPs = [
        "500 1 ?? S /Applications/Cursor.app/Contents/Frameworks/Cursor Helper.app/Contents/MacOS/Cursor Helper ptyHost",
        "510 500 ttys009 Ss /bin/zsh",
        "520 510 ttys009 S+ codex",
      ].join("\n");
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: (cmd) => {
            if (cmd === "ps") return { status: 0, stdout: vscodeCodexPs };
            if (cmd === "lsof") return { status: 0, stdout: `p520\nfcwd\nn${detDir}\n` };
            throw new Error("unexpected osascript call for VS Code");
          },
        }),
        "vscode:510|/dev/ttys009"
      );

      // Terminal.app discovery
      const termAppCodexPs = [
        "700 1 ?? S /System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal",
        "710 700 ttys004 Ss /usr/bin/login -pf ramin",
        "720 710 ttys004 S -zsh",
        "730 720 ttys004 S+ codex",
      ].join("\n");
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: (cmd, args) => {
            if (cmd === "ps") return { status: 0, stdout: termAppCodexPs };
            if (cmd === "lsof") return { status: 0, stdout: `p730\nfcwd\nn${detDir}\n` };
            if (cmd === "osascript" && args[1]?.includes('application "Terminal"')) {
              return { status: 0, stdout: "/dev/ttys004\n" };
            }
            return { status: 1, stdout: "" };
          },
        }),
        "terminal:/dev/ttys004"
      );

      // Ghostty discovery
      const ghosttyCodexPs = [
        "800 1 ?? S /Applications/Ghostty.app/Contents/MacOS/ghostty",
        "810 800 ttys005 Ss /bin/zsh",
        "820 810 ttys005 S+ codex",
      ].join("\n");
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: (cmd, args) => {
            if (cmd === "ps") return { status: 0, stdout: ghosttyCodexPs };
            if (cmd === "lsof") return { status: 0, stdout: `p820\nfcwd\nn${detDir}\n` };
            if (cmd === "osascript" && args[1]?.includes('application "Ghostty"')) {
              return { status: 0, stdout: "GHOST-CODEX-1\n" };
            }
            return { status: 1, stdout: "" };
          },
        }),
        "ghostty:GHOST-CODEX-1|/dev/ttys005"
      );

      // Never misclassifies a tmux pane PTY as a native terminal
      const tmuxCodexPs = [
        "900 1 ?? Ss tmux new-session -d",
        "910 900 ttys010 Ss -zsh",
        "920 910 ttys010 S+ codex",
      ].join("\n");
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: (cmd) => {
            if (cmd === "ps") return { status: 0, stdout: tmuxCodexPs };
            if (cmd === "lsof") return { status: 0, stdout: `p920\nfcwd\nn${detDir}\n` };
            return { status: 1, stdout: "" };
          },
        }),
        null
      );

      // Ambiguous: two codex sessions in the same cwd on different TTYs -> returns null
      const dupCodexPs = [
        "12867 1 ?? S /Applications/iTerm.app/Contents/MacOS/iTermServer",
        "32017 12867 ttys007 S -zsh",
        "33004 32017 ttys007 S+ codex",
        "32018 12867 ttys008 S -zsh",
        "33005 32018 ttys008 S+ codex",
      ].join("\n");
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: (cmd) => {
            if (cmd === "ps") return { status: 0, stdout: dupCodexPs };
            if (cmd === "lsof") return { status: 0, stdout: `p33004\nfcwd\nn${detDir}\np33005\nfcwd\nn${detDir}\n` };
            return { status: 0, stdout: "SHOULD-NOT-BE-USED\n" };
          },
        }),
        null
      );

      // Ctrl-Z stopped codex process is ignored
      const stoppedCodexPs = [
        "12867 1 ?? S /Applications/iTerm.app/Contents/MacOS/iTermServer",
        "32017 12867 ttys007 S+ -zsh",
        "33004 32017 ttys007 T codex",
      ].join("\n");
      assert.equal(
        findUniqueTerminalTargetForHarness({
          harness: "codex",
          cwd: detDir,
          platform: "darwin",
          env: {},
          runner: (cmd) => {
            if (cmd === "ps") return { status: 0, stdout: stoppedCodexPs };
            return { status: 1, stdout: "" };
          },
        }),
        null
      );
    } finally {
      rmSync(detDir, { recursive: true, force: true });
    }
  }

  // ---------------------------------------------------------------------------
  // 26. Release notes (CHANGELOG.md), version banner, and x-harness update/upgrade
  // ---------------------------------------------------------------------------
  {
    const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
    // Verify the repo's seeded CHANGELOG.md parses cleanly with all major releases
    const repoChangelog = readFileSync(resolve(REPO_ROOT, "CHANGELOG.md"), "utf8");
    const parsedRepo = parseChangelog(repoChangelog);
    const headings = parsedRepo.map((s) => s.heading);
    assert.ok(headings.includes("Unreleased"), "CHANGELOG.md should include [Unreleased]");
    assert.ok(headings.includes("0.5.0"), "CHANGELOG.md should include [0.5.0]");
    assert.ok(headings.includes("0.1.0"), "CHANGELOG.md should include [0.1.0]");
    const unreleased = parsedRepo.find((s) => s.heading === "Unreleased");
    assert.ok(unreleased.categories.some((c) => c.name === "Added" && c.items.length >= 10));
    assert.ok(unreleased.categories.some((c) => c.name === "Fixed" && c.items.length >= 5));

    // Path 1: CHANGELOG diff extracts only newly added bullets
    const clBefore = [
      "# Release Notes",
      "## [Unreleased]",
      "### Added",
      "- Existing feature (#24).",
      "## [0.5.0] - 2026-12-01",
      "### Added",
      "- Old launch command.",
    ].join("\n");
    const clAfter = [
      "# Release Notes",
      "## [Unreleased]",
      "### Added",
      "- Brand new update command (#26).",
      "- Existing feature (#24).",
      "### Fixed",
      "- Fixed edge case (#27).",
      "## [0.5.0] - 2026-12-01",
      "### Added",
      "- Old launch command.",
    ].join("\n");
    const diffNotes = extractReleaseNotes({
      beforeChangelog: clBefore,
      afterChangelog: clAfter,
      beforeVersion: "0.5.0",
      commits: [{ sha: "aaaa111", date: "2026-12-21", subject: "Add update command (#26)" }],
    });
    assert.equal(diffNotes.source, "changelog-diff");
    assert.equal(diffNotes.entries.length, 1);
    assert.equal(diffNotes.entries[0].categories.length, 2);
    assert.deepEqual(diffNotes.entries[0].categories[0].items, ["Brand new update command (#26)."]);
    assert.deepEqual(diffNotes.entries[0].categories[1].items, ["Fixed edge case (#27)."]);
    const renderedDiff = formatReleaseNotesText(diffNotes);
    assert.ok(renderedDiff.includes("Brand new update command (#26)"));
    assert.ok(!renderedDiff.includes("Existing feature (#24)"));

    // Path 2: First update from pre-CHANGELOG commit only matches PRs in range (+ unreferenced Unreleased)
    const matchedNotes = extractReleaseNotes({
      beforeChangelog: null,
      afterChangelog: repoChangelog,
      beforeVersion: "0.5.0",
      commits: [
        { sha: "80dbd9e", date: "2026-12-18", subject: "Fix iTerm2 auto-wake (#25)" },
        { sha: "28e0ed2", date: "2026-12-18", subject: "Add native auto-wake (#24)" },
      ],
    });
    assert.equal(matchedNotes.source, "changelog-matched");
    const matchedText = formatReleaseNotesText(matchedNotes);
    assert.ok(matchedText.includes("#24"), "should include PR #24");
    assert.ok(matchedText.includes("#25"), "should include PR #25");
    assert.ok(matchedText.includes("x-harness update"), "should include unreferenced Unreleased update entry");
    assert.ok(!matchedText.includes("#20"), "should not include older PR #20 outside commit range");
    assert.ok(!matchedText.includes("0.5.0"), "should not include already-installed 0.5.0 section");

    // Path 3: Fallback to git-log when CHANGELOG.md wasn't changed
    const fallbackNotes = extractReleaseNotes({
      beforeChangelog: clAfter,
      afterChangelog: clAfter,
      beforeVersion: "0.5.0",
      commits: [{ sha: "bbbb222", date: "2026-12-21", subject: "chore: tidy helper" }],
    });
    assert.equal(fallbackNotes.source, "git-log");
    assert.ok(formatReleaseNotesText(fallbackNotes).includes("bbbb222 chore: tidy helper"));

    // Unknown arg detection rejects typos and accepts valid flags
    assert.deepEqual(findUnknownUpdateArgs(["--check", "--json", "--only", "claude", "--no-hooks"]), []);
    assert.deepEqual(findUnknownUpdateArgs(["--chcek"]), ["--chcek"]);
    assert.deepEqual(findUnknownUpdateArgs(["--only"]), ["--only (missing value)"]);

    // CLI --version, update --help, upgrade --help, and invalid flag exit code
    const verOut = spawnSync(process.execPath, [resolve(REPO_ROOT, "bin", "x-harness.mjs"), "--version"], {
      encoding: "utf8",
    });
    assert.equal(verOut.status, 0);
    assert.match(verOut.stdout.trim(), /^x-harness v\d+\.\d+\.\d+/);
    assert.equal(verOut.stdout.trim(), formatVersionBanner({ pkgRoot: REPO_ROOT }));

    for (const sub of ["update", "upgrade"]) {
      const helpOut = spawnSync(process.execPath, [resolve(REPO_ROOT, "bin", "x-harness.mjs"), sub, "--help"], {
        encoding: "utf8",
      });
      assert.equal(helpOut.status, 0);
      assert.ok(helpOut.stdout.includes("x-harness update [options]"));
    }

    const badArgOut = spawnSync(process.execPath, [resolve(REPO_ROOT, "bin", "x-harness.mjs"), "update", "--bogus"], {
      encoding: "utf8",
    });
    assert.equal(badArgOut.status, 2);
    assert.ok(badArgOut.stderr.includes("Unknown argument"));

    // End-to-end git update flow with an isolated bare remote, working clone, fake HOME, and fake X_HARNESS_DIR
    const updTmp = mkdtempSync(join(tmpdir(), "x-harness-update-test-"));
    try {
      const bareRemote = join(updTmp, "remote.git");
      const seedRepo = join(updTmp, "seed");
      const userClone = join(updTmp, "clone");
      const fakeHome = join(updTmp, "home");
      const fakeData = join(updTmp, "data");
      mkdirSync(join(fakeHome, ".claude"), { recursive: true });
      mkdirSync(join(fakeHome, ".local", "bin"), { recursive: true });

      const gitRun = (cwd, args) => {
        const r = spawnSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        });
        assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
        return r.stdout.trim();
      };

      gitRun(updTmp, ["init", "--bare", "-b", "main", bareRemote]);
      mkdirSync(seedRepo, { recursive: true });
      gitRun(seedRepo, ["init", "-b", "main"]);
      // Minimal working x-harness checkout (real bin/src + 1 skill + package.json + CHANGELOG.md)
      cpSync(resolve(REPO_ROOT, "bin"), join(seedRepo, "bin"), { recursive: true });
      cpSync(resolve(REPO_ROOT, "src"), join(seedRepo, "src"), { recursive: true });
      writeFileSync(
        join(seedRepo, "package.json"),
        JSON.stringify({ name: "@dupe/x-harness", version: "0.5.0", type: "module" }, null, 2) + "\n",
      );
      mkdirSync(join(seedRepo, "skills", "alpha"), { recursive: true });
      writeFileSync(
        join(seedRepo, "skills", "alpha", "SKILL.md"),
        "---\nname: alpha\ndescription: Alpha v1\n---\n# Alpha v1\n",
      );
      writeFileSync(
        join(seedRepo, "CHANGELOG.md"),
        "# Release Notes\n\n## [Unreleased]\n\n### Added\n- Initial alpha skill (#1).\n",
      );
      gitRun(seedRepo, ["add", "."]);
      gitRun(seedRepo, ["commit", "-m", "Initial v0.5.0"]);
      gitRun(seedRepo, ["remote", "add", "origin", bareRemote]);
      gitRun(seedRepo, ["push", "-u", "origin", "main"]);

      // Clone for the user and run initial `init`
      gitRun(updTmp, ["clone", bareRemote, userClone]);
      const v1Sha = gitRun(userClone, ["rev-parse", "HEAD"]);
      const initRes = spawnSync(process.execPath, [join(userClone, "bin", "x-harness.mjs"), "init", "--only", "claude"], {
        cwd: userClone,
        encoding: "utf8",
        env: { ...process.env, HOME: fakeHome, X_HARNESS_DIR: fakeData },
      });
      assert.equal(initRes.status, 0, `initial init failed: ${initRes.stderr}`);
      const stateAfterInit = readInstallState({ dataDir: fakeData });
      assert.equal(stateAfterInit.commit, v1Sha);
      assert.equal(stateAfterInit.version, "0.5.0");

      // Running update when already at latest reports up_to_date
      const upToDateLines = [];
      const upToDateRes = await runUpdateFlow(
        {},
        {
          pkgRoot: userClone,
          home: fakeHome,
          dataDir: fakeData,
          log: (m) => upToDateLines.push(m),
          err: (m) => upToDateLines.push(m),
        },
      );
      assert.equal(upToDateRes.exitCode, 0);
      assert.equal(upToDateRes.summary.up_to_date, true);
      assert.ok(upToDateLines.join("\n").includes("already up to date"));

      // Push a new release to remote: bump to 0.6.0, update alpha skill, add beta skill, add CHANGELOG bullet
      writeFileSync(
        join(seedRepo, "package.json"),
        JSON.stringify({ name: "@dupe/x-harness", version: "0.6.0", type: "module" }, null, 2) + "\n",
      );
      writeFileSync(
        join(seedRepo, "skills", "alpha", "SKILL.md"),
        "---\nname: alpha\ndescription: Alpha v2\n---\n# Alpha v2\n",
      );
      mkdirSync(join(seedRepo, "skills", "beta"), { recursive: true });
      writeFileSync(
        join(seedRepo, "skills", "beta", "SKILL.md"),
        "---\nname: beta\ndescription: Beta v1\n---\n# Beta v1\n",
      );
      writeFileSync(
        join(seedRepo, "CHANGELOG.md"),
        [
          "# Release Notes",
          "",
          "## [0.6.0] - 2026-12-21",
          "",
          "### Added",
          "- Added beta skill and improved alpha skill (#26).",
          "- Initial alpha skill (#1).",
        ].join("\n") + "\n",
      );
      gitRun(seedRepo, ["add", "."]);
      gitRun(seedRepo, ["commit", "-m", "Add beta skill and bump to 0.6.0 (#26)"]);
      gitRun(seedRepo, ["push", "origin", "main"]);
      const v2Sha = gitRun(seedRepo, ["rev-parse", "HEAD"]);

      // 1) --check previews release notes & local skill changes without mutating repo, .git metadata, or HOME
      const fetchHeadPath = join(userClone, ".git", "FETCH_HEAD");
      const fetchHeadBefore = existsSync(fetchHeadPath) ? readFileSync(fetchHeadPath, "utf8") : null;
      const trackingRefBefore = gitRun(userClone, ["rev-parse", "refs/remotes/origin/main"]);
      assert.equal(trackingRefBefore, v1Sha);
      const checkOut = [];
      const checkRes = await runUpdateFlow(
        { check: true, only: "claude" },
        {
          pkgRoot: userClone,
          home: fakeHome,
          dataDir: fakeData,
          log: (m) => checkOut.push(m),
          err: (m) => checkOut.push(m),
        },
      );
      assert.equal(checkRes.exitCode, 0);
      assert.equal(checkRes.summary.up_to_date, false);
      assert.equal(checkRes.summary.current.version, "0.5.0");
      assert.equal(checkRes.summary.latest.version, "0.6.0");
      assert.deepEqual(checkRes.summary.local_changes.skillsAdded, ["beta"]);
      assert.deepEqual(checkRes.summary.local_changes.skillsUpdated, ["alpha"]);
      const checkText = checkOut.join("\n");
      assert.ok(checkText.includes("Added beta skill and improved alpha skill (#26)"));
      assert.ok(checkText.includes("Skills to add (1): beta"));
      assert.ok(checkText.includes("Skills to update (1): alpha"));
      assert.equal(gitRun(userClone, ["rev-parse", "HEAD"]), v1Sha, "--check must not pull");
      assert.equal(
        gitRun(userClone, ["rev-parse", "refs/remotes/origin/main"]),
        v1Sha,
        "--check must not update remote-tracking refs",
      );
      assert.equal(
        existsSync(fetchHeadPath) ? readFileSync(fetchHeadPath, "utf8") : null,
        fetchHeadBefore,
        "--check must not mutate .git/FETCH_HEAD",
      );
      assert.equal(existsSync(join(fakeHome, ".agents", "skills", "beta")), false, "--check must not install skills");

      // 2) Dirty tracked file blocks real update (exit 1) while --check still succeeds
      writeFileSync(join(userClone, "CHANGELOG.md"), "# dirty local edit\n");
      const dirtyErr = [];
      const dirtyRes = await runUpdateFlow(
        { only: "claude" },
        {
          pkgRoot: userClone,
          home: fakeHome,
          dataDir: fakeData,
          log: () => {},
          err: (m) => dirtyErr.push(m),
        },
      );
      assert.equal(dirtyRes.exitCode, 1);
      assert.ok(dirtyErr.join("\n").includes("uncommitted changes"));
      gitRun(userClone, ["checkout", "--", "CHANGELOG.md"]);

      // 3) Real update via CLI `upgrade` alias fast-forwards repo and re-runs fresh `init`
      const upgradeCli = spawnSync(
        process.execPath,
        [join(userClone, "bin", "x-harness.mjs"), "upgrade", "--only", "claude"],
        {
          cwd: userClone,
          encoding: "utf8",
          env: { ...process.env, HOME: fakeHome, X_HARNESS_DIR: fakeData },
        },
      );
      assert.equal(upgradeCli.status, 0, `upgrade CLI failed: ${upgradeCli.stderr}`);
      assert.ok(upgradeCli.stdout.includes("Added beta skill and improved alpha skill (#26)"));
      assert.ok(upgradeCli.stdout.includes("Updated x-harness to v0.6.0"));
      assert.equal(gitRun(userClone, ["rev-parse", "HEAD"]), v2Sha);
      assert.equal(existsSync(join(fakeHome, ".agents", "skills", "beta", "SKILL.md")), true);
      assert.ok(readFileSync(join(fakeHome, ".agents", "skills", "alpha", "SKILL.md"), "utf8").includes("Alpha v2"));
      assert.equal(readInstallState({ dataDir: fakeData }).commit, v2Sha);

      // 4) Manual `git pull` before `x-harness update` still detects changes since prior init
      mkdirSync(join(seedRepo, "skills", "gamma"), { recursive: true });
      writeFileSync(
        join(seedRepo, "skills", "gamma", "SKILL.md"),
        "---\nname: gamma\ndescription: Gamma v1\n---\n# Gamma v1\n",
      );
      writeFileSync(
        join(seedRepo, "CHANGELOG.md"),
        readFileSync(join(seedRepo, "CHANGELOG.md"), "utf8") + "- Added gamma skill (#27).\n",
      );
      gitRun(seedRepo, ["add", "."]);
      gitRun(seedRepo, ["commit", "-m", "Add gamma skill (#27)"]);
      gitRun(seedRepo, ["push", "origin", "main"]);
      const v3Sha = gitRun(seedRepo, ["rev-parse", "HEAD"]);
      gitRun(userClone, ["pull", "--ff-only"]);

      const postManualPullOut = [];
      const postManualPullRes = await runUpdateFlow(
        { only: "claude" },
        {
          pkgRoot: userClone,
          home: fakeHome,
          dataDir: fakeData,
          log: (m) => postManualPullOut.push(m),
          err: (m) => postManualPullOut.push(m),
        },
      );
      assert.equal(postManualPullRes.exitCode, 0);
      assert.equal(postManualPullRes.summary.pulled, false);
      assert.equal(postManualPullRes.summary.initialized, true);
      assert.deepEqual(postManualPullRes.summary.local_changes.skillsAdded, ["gamma"]);
      assert.ok(postManualPullOut.join("\n").includes("Added gamma skill (#27)"));
      assert.equal(existsSync(join(fakeHome, ".agents", "skills", "gamma", "SKILL.md")), true);
      assert.equal(readInstallState({ dataDir: fakeData }).commit, v3Sha);

      // 5) Diverged branch refuses safely (exit 1) in both --check (read-only) and real update
      writeFileSync(join(seedRepo, "skills", "gamma", "SKILL.md"), "---\nname: gamma\ndescription: Remote\n---\n");
      gitRun(seedRepo, ["add", "."]);
      gitRun(seedRepo, ["commit", "-m", "Remote diverge"]);
      gitRun(seedRepo, ["push", "origin", "main"]);
      writeFileSync(join(userClone, "skills", "gamma", "SKILL.md"), "---\nname: gamma\ndescription: Local\n---\n");
      gitRun(userClone, ["add", "."]);
      gitRun(userClone, ["commit", "-m", "Local diverge"]);
      const divergeTrackBefore = gitRun(userClone, ["rev-parse", "refs/remotes/origin/main"]);
      const divergeCheckErr = [];
      const divergeCheckRes = await runUpdateFlow(
        { check: true, only: "claude" },
        {
          pkgRoot: userClone,
          home: fakeHome,
          dataDir: fakeData,
          log: () => {},
          err: (m) => divergeCheckErr.push(m),
        },
      );
      assert.equal(divergeCheckRes.exitCode, 1);
      assert.ok(divergeCheckErr.join("\n").includes("diverged"));
      assert.equal(
        gitRun(userClone, ["rev-parse", "refs/remotes/origin/main"]),
        divergeTrackBefore,
        "--check on diverged branch must not update remote-tracking refs",
      );
      const divergeErr = [];
      const divergeRes = await runUpdateFlow(
        { only: "claude" },
        {
          pkgRoot: userClone,
          home: fakeHome,
          dataDir: fakeData,
          log: () => {},
          err: (m) => divergeErr.push(m),
        },
      );
      assert.equal(divergeRes.exitCode, 1);
      assert.ok(divergeErr.join("\n").includes("diverged"));

      // 6) SHA-256 repository: `--check` parses 64-char blob IDs and hashes disk files with SHA-256
      const sha256Probe = spawnSync("git", ["init", "--bare", "--object-format=sha256", join(updTmp, "sha256-remote.git")], {
        encoding: "utf8",
      });
      if (sha256Probe.status === 0) {
        const s256Remote = join(updTmp, "sha256-remote.git");
        const s256Seed = join(updTmp, "sha256-seed");
        const s256Clone = join(updTmp, "sha256-clone");
        const s256Home = join(updTmp, "sha256-home");
        const s256Data = join(updTmp, "sha256-data");
        mkdirSync(join(s256Home, ".claude"), { recursive: true });
        mkdirSync(join(s256Home, ".agents", "skills", "alpha"), { recursive: true });
        gitRun(s256Remote, ["symbolic-ref", "HEAD", "refs/heads/main"]);
        mkdirSync(s256Seed, { recursive: true });
        gitRun(s256Seed, ["init", "--object-format=sha256", "-b", "main"]);
        writeFileSync(join(s256Seed, "package.json"), JSON.stringify({ name: "@dupe/x-harness", version: "0.5.0" }) + "\n");
        mkdirSync(join(s256Seed, "skills", "alpha"), { recursive: true });
        const alphaV1 = "---\nname: alpha\ndescription: Alpha v1\n---\n# Alpha v1\n";
        writeFileSync(join(s256Seed, "skills", "alpha", "SKILL.md"), alphaV1);
        writeFileSync(join(s256Home, ".agents", "skills", "alpha", "SKILL.md"), alphaV1);
        gitRun(s256Seed, ["add", "."]);
        gitRun(s256Seed, ["commit", "-m", "SHA-256 initial"]);
        gitRun(s256Seed, ["remote", "add", "origin", s256Remote]);
        gitRun(s256Seed, ["push", "-u", "origin", "main"]);
        gitRun(updTmp, ["clone", s256Remote, s256Clone]);

        // Remote adds beta and updates alpha
        writeFileSync(
          join(s256Seed, "skills", "alpha", "SKILL.md"),
          "---\nname: alpha\ndescription: Alpha v2\n---\n# Alpha v2\n",
        );
        mkdirSync(join(s256Seed, "skills", "beta"), { recursive: true });
        writeFileSync(
          join(s256Seed, "skills", "beta", "SKILL.md"),
          "---\nname: beta\ndescription: Beta v1\n---\n# Beta v1\n",
        );
        gitRun(s256Seed, ["add", "."]);
        gitRun(s256Seed, ["commit", "-m", "SHA-256 update"]);
        gitRun(s256Seed, ["push", "origin", "main"]);

        const s256Check = await runUpdateFlow(
          { check: true, only: "claude" },
          {
            pkgRoot: s256Clone,
            home: s256Home,
            dataDir: s256Data,
            log: () => {},
            err: () => {},
          },
        );
        assert.equal(s256Check.exitCode, 0);
        assert.deepEqual(s256Check.summary.local_changes.skillsAdded, ["beta"]);
        assert.deepEqual(s256Check.summary.local_changes.skillsUpdated, ["alpha"]);
      }
    } finally {
      rmSync(updTmp, { recursive: true, force: true });
    }
  }

  console.log(`ALL TESTS PASSED on ${typeof globalThis.Bun !== "undefined" ? "Bun" : "Node"} (${process.version})`);
} finally {
  agy1.close();
  agy2.close();
  claude.close();
  cleanupDb();
  rmSync(STUB_DIR, { recursive: true, force: true });
}
