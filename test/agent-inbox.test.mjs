import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installSkills, uninstallSkills } from "../src/cli.mjs";
import {
  claudeProjectSlug,
  evaluateMemoryBudget,
  formatMemorySessionContext,
  linkProjectMemory,
  MEMORY_MAX_LINES,
} from "../src/memory.mjs";
import { inferRole, inferWorkstream, workstreamEmoji } from "../src/workstream.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, "..", "bin", "x-harness.mjs");
const LEGACY_BIN = resolve(__dirname, "..", "bin", "agent-inbox.mjs");
const RUNTIME = process.execPath;
const DB_PATH = join(tmpdir(), `x-harness-test-${process.pid}.db`);

function cleanupDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(DB_PATH + suffix, { force: true });
  }
}

cleanupDb();

class McpClient {
  constructor(harness, binPath = BIN) {
    this.proc = spawn(RUNTIME, [binPath, "serve"], {
      env: { ...process.env, X_HARNESS_DB: DB_PATH, X_HARNESS_HARNESS: harness },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.nextId = 1;
    this.pending = new Map();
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
  // 1. Handshake & tool listing
  const init = await agy1.request("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.serverInfo.name, "x-harness");
  await agy2.request("initialize", { protocolVersion: "2025-03-26" });
  await claude.request("initialize", { protocolVersion: "2025-03-26" });

  const listed = await agy1.request("tools/list");
  assert.equal(listed.result.tools.length, 8);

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

  await claude.callTool("inbox_send", {
    to: "agy-review",
    thread_id: incoming.data.messages[0].thread_id,
    body: "Yes, ready now!",
  });

  const rpcRes = await sendAndWait;
  assert.equal(rpcRes.data.reply.timed_out, false);
  assert.equal(rpcRes.data.reply.messages[0].body, "Yes, ready now!");

  // Who-owes-whom: claude-api replied last, so agy-review owes claude-api a reply
  const agentList = await agy1.callTool("inbox_list_agents", { workstream: "chat" });
  const peerEntry = agentList.data.agents.find((a) => a.name === "claude-api");
  assert.equal(peerEntry.role, "builder");
  assert.equal(peerEntry.workstream, "chat");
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
  const runHookCmd = (args, stdinObj, extraEnv = {}) =>
    new Promise((resolveHook, rejectHook) => {
      const p = spawn(RUNTIME, [BIN, "hook", ...args], {
        env: { ...process.env, X_HARNESS_DB: DB_PATH, ...extraEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      p.stdout.setEncoding("utf8");
      p.stderr.setEncoding("utf8");
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", rejectHook);
      p.on("exit", (code) =>
        resolveHook({
          code,
          raw: out.trim(),
          stderr: err.trim(),
          data: out.trim() ? JSON.parse(out.trim()) : null,
        })
      );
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

  // Stop hook sees unread and requests continuation; continuationActive=true returns {}
  const agyStop = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: false,
    cwd: process.cwd(),
  });
  assert.equal(agyStop.code, 0);
  assert.equal(agyStop.data.decision, "continue");

  const agyStopLoop = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: true,
    cwd: process.cwd(),
  });
  assert.equal(agyStopLoop.code, 0);
  assert.deepEqual(agyStopLoop.data, {});

  // Peek is non-destructive
  const agyAfterHook = await agy1.callTool("inbox_check");
  assert.equal(agyAfterHook.data.count, 1);

  // 7c. Claude UserPromptSubmit + Stop + stop_hook_active loop guard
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

  const claudeStop = await runHookCmd(["--harness", "claude", "--event", "Stop"], {
    hook_event_name: "Stop",
    stop_hook_active: false,
    cwd: process.cwd(),
  });
  assert.equal(claudeStop.code, 0);
  assert.equal(claudeStop.data.decision, "block");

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
      `import { spawn } from "node:child_process";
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

  // 9. Cross-harness Memory: repo-keyed canonical dir, zero-data-loss Claude symlink migration,
  //    SessionStart injection (agy yes, claude skipped), and dual PreToolUse MEMORY.md budget guard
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
  } finally {
    rmSync(testMemHome, { recursive: true, force: true });
  }

  // 10. memory_info MCP tool returns structured repo metadata
  const memToolRes = await agy1.callTool("memory_info");
  assert.ok(memToolRes.data.repo_id);
  assert.ok(memToolRes.data.canonical_dir.includes(".agents/memory/"));

  console.log(`ALL TESTS PASSED on ${typeof globalThis.Bun !== "undefined" ? "Bun" : "Node"} (${process.version})`);
} finally {
  agy1.close();
  agy2.close();
  claude.close();
  cleanupDb();
}
