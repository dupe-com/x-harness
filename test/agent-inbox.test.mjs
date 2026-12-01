import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { installSkills, uninstallSkills } from "../src/cli.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, "..", "bin", "agent-inbox.mjs");
const RUNTIME = process.execPath;
const DB_PATH = join(tmpdir(), `agent-inbox-test-${process.pid}.db`);

function cleanupDb() {
  for (const suffix of ["", "-wal", "-shm"]) {
    rmSync(DB_PATH + suffix, { force: true });
  }
}

cleanupDb();

class McpClient {
  constructor(harness) {
    this.proc = spawn(RUNTIME, [BIN, "serve"], {
      env: { ...process.env, AGENT_INBOX_DB: DB_PATH, AGENT_INBOX_HARNESS: harness },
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
const agy2 = new McpClient("agy");
const claude = new McpClient("claude");

try {
  // 1. Handshake & tool listing
  const init = await agy1.request("initialize", { protocolVersion: "2025-03-26" });
  assert.equal(init.result.serverInfo.name, "agent-inbox");
  await agy2.request("initialize", { protocolVersion: "2025-03-26" });
  await claude.request("initialize", { protocolVersion: "2025-03-26" });

  const listed = await agy1.request("tools/list");
  assert.equal(listed.result.tools.length, 6);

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

  // 3. Explicit register + live collision guard
  await agy1.callTool("inbox_register", { name: "agy-review", summary: "Reviewing diff" });
  await claude.callTool("inbox_register", { name: "claude-api", summary: "Building endpoint" });
  const dup = await claude.callTool("inbox_register", { name: "agy-review" });
  assert.equal(dup.isError, true);

  // 4. Send + wait_for_reply_seconds in a single tool call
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

  // 5. Background `agent-inbox watch` exits 0 immediately when a message lands
  const watchProc = spawn(RUNTIME, [BIN, "watch", "--name", "agy-review", "--timeout", "5"], {
    env: { ...process.env, AGENT_INBOX_DB: DB_PATH },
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

  // 7. Lifecycle hooks (`PreInvocation` for agy, `UserPromptSubmit` for claude)
  const runHookCmd = (args, stdinObj) =>
    new Promise((resolveHook, rejectHook) => {
      const p = spawn(RUNTIME, [BIN, "hook", ...args], {
        env: { ...process.env, AGENT_INBOX_DB: DB_PATH },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      p.stdout.setEncoding("utf8");
      p.stdout.on("data", (d) => (out += d));
      p.on("error", rejectHook);
      p.on("exit", (code) => resolveHook({ code, data: JSON.parse(out.trim()) }));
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
  assert.ok(injected.includes("claude-api"), `Expected sender in hook output: ${injected}`);
  assert.ok(injected.includes("Hook test"), `Expected subject in hook output: ${injected}`);
  assert.ok(injected.includes("Please check src/api.mjs"), `Expected body in hook output: ${injected}`);

  const agyHook2 = await runHookCmd(["--harness", "agy"], {
    hookEventName: "PreInvocation",
    invocationNum: 2,
    cwd: process.cwd(),
  });
  assert.equal(agyHook2.code, 0);
  assert.deepEqual(agyHook2.data, {});

  // Peek must be non-destructive: Stop hook still sees the unread message and requests continuation
  const agyStop = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: false,
    cwd: process.cwd(),
  });
  assert.equal(agyStop.code, 0);
  assert.equal(agyStop.data.decision, "continue");
  assert.ok(agyStop.data.reason.includes("Please check src/api.mjs"));

  // Loop guard: Stop with continuationActive=true returns {}
  const agyStopLoop = await runHookCmd(["--harness", "agy", "--event", "Stop"], {
    hookEventName: "Stop",
    continuationActive: true,
    cwd: process.cwd(),
  });
  assert.equal(agyStopLoop.code, 0);
  assert.deepEqual(agyStopLoop.data, {});

  // Peek must be non-destructive: inbox_check still returns the unread message
  const agyAfterHook = await agy1.callTool("inbox_check");
  assert.equal(agyAfterHook.data.count, 1);

  // 7c. Unread message for claude -> UserPromptSubmit injects additionalContext, Stop blocks once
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
  assert.ok(claudeStop.data.reason.includes("CI is green"));

  const claudeStopLoop = await runHookCmd(["--harness", "claude", "--event", "Stop"], {
    hook_event_name: "Stop",
    stop_hook_active: true,
    cwd: process.cwd(),
  });
  assert.equal(claudeStopLoop.code, 0);
  assert.deepEqual(claudeStopLoop.data, {});

  // 7d. Regression: Stop hook does NOT block on a different live session's unread in the same cwd
  // Spawn a sibling agy MCP server under a separate intermediate host process (different ppid).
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
      env: { ...process.env, AGENT_INBOX_DB: DB_PATH, AGENT_INBOX_HARNESS: "agy" },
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
    // Send unread to agy-sibling only; agy-review (our host process) has 0 unread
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
  const testHomeStd = join(tmpdir(), `agent-inbox-home-std-${process.pid}`);
  const testHomeDot = join(tmpdir(), `agent-inbox-home-dot-${process.pid}`);
  try {
    // 8a. Standard home: replaces legacy copied dir with relative symlink, idempotent, cleans up on uninstall
    mkdirSync(join(testHomeStd, ".claude", "skills", "agent-inbox"), { recursive: true });
    writeFileSync(join(testHomeStd, ".claude", "skills", "agent-inbox", "SKILL.md"), "old copy");
    mkdirSync(join(testHomeStd, ".codex"), { recursive: true });

    const r1 = installSkills({ home: testHomeStd, selectedHarnesses: ["claude", "codex"] });
    assert.ok(r1.some((x) => x.mode === "canonical"));
    const claudeLink = join(testHomeStd, ".claude", "skills", "agent-inbox");
    const codexLink = join(testHomeStd, ".codex", "skills", "agent-inbox");
    const canonicalSkill = join(testHomeStd, ".agents", "skills", "agent-inbox");
    assert.equal(lstatSync(claudeLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(claudeLink), "../../.agents/skills/agent-inbox");
    assert.equal(realpathSync(claudeLink), realpathSync(canonicalSkill));
    assert.equal(lstatSync(codexLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(codexLink), "../../.agents/skills/agent-inbox");
    assert.equal(realpathSync(codexLink), realpathSync(canonicalSkill));

    // Idempotent re-run preserves symlinks
    installSkills({ home: testHomeStd, selectedHarnesses: ["claude", "codex"] });
    assert.equal(readlinkSync(claudeLink), "../../.agents/skills/agent-inbox");

    // Uninstall removes symlinks and canonical skill
    const removed = uninstallSkills({ home: testHomeStd });
    assert.ok(removed.length >= 3);
    assert.equal(existsSync(claudeLink), false);
    assert.equal(existsSync(codexLink), false);
    assert.equal(existsSync(canonicalSkill), false);

    // 8b. Dotfiles-symlinked home (~/.agents/skills -> dotfiles/dot-agents/skills, ~/.claude/skills -> dotfiles/claude/skills)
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
    const dotClaudeLink = join(testHomeDot, ".claude", "skills", "agent-inbox");
    const dotCodexLink = join(testHomeDot, ".codex", "skills", "agent-inbox");
    const dotCanonical = join(testHomeDot, ".agents", "skills", "agent-inbox");
    assert.equal(lstatSync(dotClaudeLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(dotClaudeLink), "../../dot-agents/skills/agent-inbox");
    assert.equal(realpathSync(dotClaudeLink), realpathSync(dotCanonical));
    assert.equal(lstatSync(dotCodexLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(dotCodexLink), "../../.agents/skills/agent-inbox");
    assert.equal(realpathSync(dotCodexLink), realpathSync(dotCanonical));
  } finally {
    rmSync(testHomeStd, { recursive: true, force: true });
    rmSync(testHomeDot, { recursive: true, force: true });
  }

  console.log(`ALL TESTS PASSED on ${typeof globalThis.Bun !== "undefined" ? "Bun" : "Node"} (${process.version})`);
} finally {
  agy1.close();
  agy2.close();
  claude.close();
  cleanupDb();
}
