import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInboxSession, sleep } from "./core.mjs";
import { openDatabase, resolveDbPath } from "./db.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, "..");
const BIN_PATH = resolve(PKG_ROOT, "bin", "agent-inbox.mjs");
const SKILL_SRC = resolve(PKG_ROOT, "skills", "agent-inbox", "SKILL.md");

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return flags;
}

function getRuntimeInvocation() {
  return {
    command: process.execPath,
    args: [BIN_PATH, "serve"],
  };
}

function readJsonSafe(path) {
  if (!existsSync(path)) return {};
  const txt = readFileSync(path, "utf8").trim();
  return txt ? JSON.parse(txt) : {};
}

function writeJsonSafe(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  if (mode) {
    try {
      chmodSync(path, mode);
    } catch {
      // Ignore on non-POSIX
    }
  }
}

function getHarnessSpecs(home = homedir()) {
  const { command, args } = getRuntimeInvocation();
  return {
    agy: {
      label: "Antigravity (agy)",
      detectDir: join(home, ".gemini"),
      configPath: join(home, ".gemini", "config", "mcp_config.json"),
      install() {
        const data = readJsonSafe(this.configPath);
        data.mcpServers = data.mcpServers || {};
        data.mcpServers["agent-inbox"] = {
          command,
          args,
          env: { AGENT_INBOX_HARNESS: "agy" },
        };
        writeJsonSafe(this.configPath, data, 0o600);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        if (!data.mcpServers?.["agent-inbox"]) return false;
        delete data.mcpServers["agent-inbox"];
        writeJsonSafe(this.configPath, data, 0o600);
        return true;
      },
      isConfigured() {
        return Boolean(readJsonSafe(this.configPath).mcpServers?.["agent-inbox"]);
      },
    },
    claude: {
      label: "Claude Code",
      detectDir: join(home, ".claude"),
      configPath: join(home, ".claude.json"),
      install() {
        const data = readJsonSafe(this.configPath);
        data.mcpServers = data.mcpServers || {};
        data.mcpServers["agent-inbox"] = {
          command,
          args,
          env: { AGENT_INBOX_HARNESS: "claude" },
        };
        writeJsonSafe(this.configPath, data);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        if (!data.mcpServers?.["agent-inbox"]) return false;
        delete data.mcpServers["agent-inbox"];
        writeJsonSafe(this.configPath, data);
        return true;
      },
      isConfigured() {
        return Boolean(readJsonSafe(this.configPath).mcpServers?.["agent-inbox"]);
      },
    },
    codex: {
      label: "Codex",
      detectDir: join(home, ".codex"),
      configPath: join(home, ".codex", "config.toml"),
      install() {
        mkdirSync(dirname(this.configPath), { recursive: true });
        const existing = existsSync(this.configPath) ? readFileSync(this.configPath, "utf8") : "";
        const sectionRe = /\n?\[mcp_servers\.agent-inbox\][\s\S]*?(?=\n\[|\s*$)/;
        const cleaned = existing.replace(sectionRe, "").trimEnd();
        const argsToml = args.map((a) => JSON.stringify(a)).join(", ");
        const block = [
          "[mcp_servers.agent-inbox]",
          `command = ${JSON.stringify(command)}`,
          `args = [${argsToml}]`,
          'env = { AGENT_INBOX_HARNESS = "codex" }',
          "startup_timeout_sec = 15",
          "tool_timeout_sec = 120",
        ].join("\n");
        writeFileSync(this.configPath, `${cleaned ? `${cleaned}\n\n` : ""}${block}\n`, "utf8");
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const existing = readFileSync(this.configPath, "utf8");
        const sectionRe = /\n?\[mcp_servers\.agent-inbox\][\s\S]*?(?=\n\[|\s*$)/;
        if (!sectionRe.test(existing)) return false;
        writeFileSync(this.configPath, `${existing.replace(sectionRe, "").trimEnd()}\n`, "utf8");
        return true;
      },
      isConfigured() {
        if (!existsSync(this.configPath)) return false;
        return /\[mcp_servers\.agent-inbox\]/.test(readFileSync(this.configPath, "utf8"));
      },
    },
    opencode: {
      label: "OpenCode",
      detectDir: join(home, ".config", "opencode"),
      configPath: join(home, ".config", "opencode", "opencode.json"),
      install() {
        const data = readJsonSafe(this.configPath);
        data.mcp = data.mcp || {};
        data.mcp["agent-inbox"] = {
          type: "local",
          command: [command, ...args],
          environment: { AGENT_INBOX_HARNESS: "opencode" },
          enabled: true,
        };
        writeJsonSafe(this.configPath, data);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        if (!data.mcp?.["agent-inbox"]) return false;
        delete data.mcp["agent-inbox"];
        writeJsonSafe(this.configPath, data);
        return true;
      },
      isConfigured() {
        return Boolean(readJsonSafe(this.configPath).mcp?.["agent-inbox"]);
      },
    },
    cursor: {
      label: "Cursor",
      detectDir: join(home, ".cursor"),
      configPath: join(home, ".cursor", "mcp.json"),
      install() {
        const data = readJsonSafe(this.configPath);
        data.mcpServers = data.mcpServers || {};
        data.mcpServers["agent-inbox"] = {
          command,
          args,
          env: { AGENT_INBOX_HARNESS: "cursor" },
        };
        writeJsonSafe(this.configPath, data);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        if (!data.mcpServers?.["agent-inbox"]) return false;
        delete data.mcpServers["agent-inbox"];
        writeJsonSafe(this.configPath, data);
        return true;
      },
      isConfigured() {
        return Boolean(readJsonSafe(this.configPath).mcpServers?.["agent-inbox"]);
      },
    },
  };
}

export async function runWatch(argv) {
  const flags = parseFlags(argv);
  const name = flags.name || flags.handle;
  if (!name || name === true) {
    console.error("Usage: agent-inbox watch --name <handle> [--timeout 3600] [--thread <id>] [--from <sender>] [--peek]");
    process.exit(2);
  }
  const timeoutSec = Math.max(1, Number(flags.timeout ?? 3600));
  const markRead = !Boolean(flags.peek);
  const threadId = typeof flags.thread === "string" ? flags.thread : undefined;
  const from = typeof flags.from === "string" ? flags.from : undefined;

  const db = await openDatabase();
  const session = createInboxSession(db, { autoRegister: false });
  const deadline = Date.now() + timeoutSec * 1000;

  try {
    while (true) {
      const msgs = session.fetchMessages({
        forName: String(name),
        includeRead: false,
        threadId,
        from,
        markRead,
      });
      if (msgs.length > 0) {
        console.log(
          JSON.stringify(
            { handle: String(name), timed_out: false, count: msgs.length, messages: msgs },
            null,
            2
          )
        );
        process.exit(0);
      }
      if (Date.now() >= deadline) {
        console.log(
          JSON.stringify({ handle: String(name), timed_out: true, count: 0, messages: [] }, null, 2)
        );
        process.exit(124);
      }
      await sleep(200);
    }
  } finally {
    db.close();
  }
}

export async function runInit(argv) {
  const flags = parseFlags(argv);
  const specs = getHarnessSpecs();
  const selected =
    typeof flags.only === "string"
      ? flags.only.split(",").map((s) => s.trim()).filter(Boolean)
      : Object.keys(specs).filter((k) => existsSync(specs[k].detectDir));

  if (selected.length === 0) {
    console.log("No supported harnesses detected (~/.gemini, ~/.claude, ~/.codex, ~/.config/opencode, ~/.cursor).");
    console.log("Pass --only agy,claude,codex,opencode,cursor to force installation.");
    return;
  }

  for (const key of selected) {
    const spec = specs[key];
    if (!spec) {
      console.error(`Unknown harness: ${key}`);
      continue;
    }
    spec.install();
    console.log(`[ok] ${spec.label} -> ${spec.configPath}`);
  }

  if (!flags["no-skill"] && existsSync(SKILL_SRC)) {
    const targets = [
      join(homedir(), ".agents", "skills", "agent-inbox", "SKILL.md"),
      ...(existsSync(join(homedir(), ".claude"))
        ? [join(homedir(), ".claude", "skills", "agent-inbox", "SKILL.md")]
        : []),
    ];
    for (const dest of targets) {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(SKILL_SRC, dest);
      console.log(`[ok] skill -> ${dest}`);
    }
  }

  console.log("\nDone! Restart or open fresh agent sessions to connect to agent-inbox.");
}

export async function runStatus() {
  const specs = getHarnessSpecs();
  const dbPath = resolveDbPath();
  console.log(`Database: ${dbPath}`);
  console.log("\nHarnesses:");
  for (const [key, spec] of Object.entries(specs)) {
    const status = spec.isConfigured()
      ? "configured"
      : existsSync(spec.detectDir)
        ? "detected (not configured)"
        : "not installed";
    console.log(`  - ${key.padEnd(10)} ${status}`);
  }

  if (existsSync(dbPath)) {
    const db = await openDatabase(dbPath);
    const session = createInboxSession(db, { autoRegister: false });
    const agents = session.listAgents(false);
    console.log(`\nOnline agents (${agents.length}):`);
    for (const a of agents) {
      console.log(
        `  - ${a.name} (${a.harness}, branch=${a.branch ?? "-"}, unread=${a.unread_count})${
          a.summary ? ` — ${a.summary}` : ""
        }`
      );
    }
    db.close();
  }
}

export async function runUninstall(argv) {
  const flags = parseFlags(argv);
  const specs = getHarnessSpecs();
  for (const [, spec] of Object.entries(specs)) {
    if (spec.uninstall()) {
      console.log(`[removed] ${spec.label} (${spec.configPath})`);
    }
  }
  if (flags.purge) {
    const dbPath = resolveDbPath();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(dbPath + suffix, { force: true });
    }
    console.log(`[purged] ${dbPath}`);
  }
}
