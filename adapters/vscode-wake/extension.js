"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vscode = require("vscode");

const MAX_REQUEST_AGE_MS = 10_000;
const MAX_TEXT_LEN = 200;

function resolveWakeQueueDir() {
  const override = process.env.X_HARNESS_DIR || process.env.AGENT_INBOX_DIR;
  if (override) return path.join(override, "wake-queue");
  const base =
    os.platform() === "win32"
      ? process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local")
      : process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return path.join(base, "x-harness", "wake-queue");
}

function writeAckAtomic(queueDir, id, payload) {
  const tmp = path.join(queueDir, `.${id}.ack.tmp`);
  const dest = path.join(queueDir, `${id}.ack.json`);
  fs.writeFileSync(tmp, JSON.stringify(payload), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, dest);
}

function isSafeWakeText(text) {
  return (
    typeof text === "string" &&
    text.length > 0 &&
    text.length <= MAX_TEXT_LEN &&
    !/[\r\n\x00-\x1f\x7f]/.test(text)
  );
}

async function findTerminalByShellPid(shellPid) {
  for (const term of vscode.window.terminals) {
    try {
      const pid = await term.processId;
      if (pid === shellPid) return term;
    } catch {
      // Terminal may have closed while iterating
    }
  }
  return null;
}

function activate(context) {
  const queueDir = resolveWakeQueueDir();
  try {
    fs.mkdirSync(queueDir, { recursive: true, mode: 0o700 });
  } catch {
    return;
  }

  const inFlight = new Set();

  async function processRequestFile(fileName) {
    if (!fileName || !fileName.endsWith(".req.json") || inFlight.has(fileName)) return;
    inFlight.add(fileName);
    const reqPath = path.join(queueDir, fileName);
    try {
      if (!fs.existsSync(reqPath)) return;
      const req = JSON.parse(fs.readFileSync(reqPath, "utf8"));
      const id = String(req?.id || "");
      const shellPid = Number(req?.shellPid);
      const createdAt = Number(req?.createdAt || 0);
      if (!id || !Number.isInteger(shellPid) || shellPid <= 1) return;
      if (!isSafeWakeText(req?.text)) return;
      if (!createdAt || Date.now() - createdAt > MAX_REQUEST_AGE_MS) return;

      const ackPath = path.join(queueDir, `${id}.ack.json`);
      if (fs.existsSync(ackPath)) return;

      // Only the VS Code window that actually owns `shellPid` handles and acks the request,
      // so multiple open VS Code / Cursor windows never race each other.
      const term = await findTerminalByShellPid(shellPid);
      if (!term) return;

      const delayMs = Math.min(1000, Math.max(0, Number(req?.enterDelayMs ?? 350) || 0));
      term.sendText(req.text, false);
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      term.sendText("", true);
      writeAckAtomic(queueDir, id, { ok: true, ackedAt: Date.now() });
    } catch {
      // Fail-open; sender falls back cleanly on timeout
    } finally {
      inFlight.delete(fileName);
    }
  }

  function scanQueue() {
    try {
      for (const file of fs.readdirSync(queueDir)) {
        if (file.endsWith(".req.json")) {
          void processRequestFile(file);
        }
      }
    } catch {
      // Ignore transient errors
    }
  }

  let watcher = null;
  try {
    watcher = fs.watch(queueDir, (_eventType, fileName) => {
      if (fileName && String(fileName).endsWith(".req.json")) {
        void processRequestFile(String(fileName));
      } else {
        scanQueue();
      }
    });
  } catch {
    // Fallback to occasional scan only if fs.watch fails
  }

  scanQueue();
  context.subscriptions.push({
    dispose() {
      try {
        watcher?.close();
      } catch {
        // Ignore
      }
    },
  });
}

function deactivate() {}

module.exports = { activate, deactivate };
