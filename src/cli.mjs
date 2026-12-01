import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInboxSession, sleep } from "./core.mjs";
import { openDatabase, resolveDbPath } from "./db.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, "..");
const BIN_PATH = resolve(PKG_ROOT, "bin", "agent-inbox.mjs");
const SKILLS_ROOT = resolve(PKG_ROOT, "skills");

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

function shellQuote(arg) {
  return /[^a-zA-Z0-9_./:-]/.test(arg) ? JSON.stringify(arg) : arg;
}

function getHookCommand(harness, event) {
  const base = `${shellQuote(process.execPath)} ${shellQuote(BIN_PATH)} hook --harness ${harness}`;
  return event ? `${base} --event ${event}` : base;
}

function normalizePath(p) {
  if (!p) return null;
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

async function readStdinText() {
  if (process.stdin.isTTY) return "";
  return await new Promise((resolvePromise) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (!settled) {
        settled = true;
        resolvePromise(data);
      }
    };
    const timer = setTimeout(finish, 300);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on("error", () => {
      clearTimeout(timer);
      finish();
    });
  });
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
      hookConfigPath: join(home, ".gemini", "config", "hooks.json"),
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
      installHook() {
        const data = readJsonSafe(this.hookConfigPath);
        data["agent-inbox"] = {
          SessionStart: [
            {
              type: "command",
              command: getHookCommand("agy", "SessionStart"),
              timeout: 5,
            },
          ],
          PreInvocation: [
            {
              type: "command",
              command: getHookCommand("agy", "PreInvocation"),
              timeout: 5,
            },
          ],
          Stop: [
            {
              type: "command",
              command: getHookCommand("agy", "Stop"),
              timeout: 5,
            },
          ],
        };
        writeJsonSafe(this.hookConfigPath, data, 0o600);
      },
      uninstallHook() {
        if (!existsSync(this.hookConfigPath)) return false;
        const data = readJsonSafe(this.hookConfigPath);
        if (!data["agent-inbox"]) return false;
        delete data["agent-inbox"];
        writeJsonSafe(this.hookConfigPath, data, 0o600);
        return true;
      },
      isHookConfigured() {
        const entry = readJsonSafe(this.hookConfigPath)["agent-inbox"];
        return Boolean(entry?.PreInvocation?.length && entry?.SessionStart?.length && entry?.Stop?.length);
      },
    },
    claude: {
      label: "Claude Code",
      detectDir: join(home, ".claude"),
      configPath: join(home, ".claude.json"),
      hookConfigPath: join(home, ".claude", "settings.json"),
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
      installHook() {
        const data = readJsonSafe(this.hookConfigPath);
        data.hooks = data.hooks || {};
        const isInboxEntry = (entry) =>
          Array.isArray(entry?.hooks) &&
          entry.hooks.some((h) => typeof h?.command === "string" && h.command.includes("agent-inbox"));
        for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
          const existing = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
          const filtered = existing.filter((entry) => !isInboxEntry(entry));
          filtered.push({
            matcher: "",
            hooks: [
              {
                type: "command",
                command: getHookCommand("claude", event),
                timeout: 5,
              },
            ],
          });
          data.hooks[event] = filtered;
        }
        writeJsonSafe(this.hookConfigPath, data, 0o600);
      },
      uninstallHook() {
        if (!existsSync(this.hookConfigPath)) return false;
        const data = readJsonSafe(this.hookConfigPath);
        if (!data.hooks || typeof data.hooks !== "object") return false;
        const isInboxEntry = (entry) =>
          Array.isArray(entry?.hooks) &&
          entry.hooks.some((h) => typeof h?.command === "string" && h.command.includes("agent-inbox"));
        let removed = false;
        for (const event of ["SessionStart", "UserPromptSubmit", "Stop"]) {
          const existing = data.hooks[event];
          if (!Array.isArray(existing)) continue;
          const filtered = existing.filter((entry) => !isInboxEntry(entry));
          if (filtered.length !== existing.length) {
            removed = true;
            if (filtered.length === 0) {
              delete data.hooks[event];
            } else {
              data.hooks[event] = filtered;
            }
          }
        }
        if (removed) {
          writeJsonSafe(this.hookConfigPath, data, 0o600);
        }
        return removed;
      },
      isHookConfigured() {
        const hooks = readJsonSafe(this.hookConfigPath).hooks;
        const hasEvent = (event) =>
          Array.isArray(hooks?.[event]) &&
          hooks[event].some(
            (entry) =>
              Array.isArray(entry?.hooks) &&
              entry.hooks.some((h) => typeof h?.command === "string" && h.command.includes("agent-inbox"))
          );
        return hasEvent("SessionStart") && hasEvent("UserPromptSubmit") && hasEvent("Stop");
      },
    },
    codex: {
      label: "Codex",
      detectDir: join(home, ".codex"),
      configPath: join(home, ".codex", "config.toml"),
      hookConfigPath: join(home, ".codex", "hooks.json"),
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
      installHook() {
        const data = readJsonSafe(this.hookConfigPath);
        const existing = Array.isArray(data.session_start) ? data.session_start : [];
        const filtered = existing.filter(
          (entry) => !(typeof entry?.command === "string" && entry.command.includes("agent-inbox"))
        );
        filtered.push({
          type: "command",
          command: getHookCommand("codex", "session_start"),
          timeout: 5,
        });
        data.session_start = filtered;
        writeJsonSafe(this.hookConfigPath, data, 0o600);
      },
      uninstallHook() {
        if (!existsSync(this.hookConfigPath)) return false;
        const data = readJsonSafe(this.hookConfigPath);
        const existing = data.session_start;
        if (!Array.isArray(existing)) return false;
        const filtered = existing.filter(
          (entry) => !(typeof entry?.command === "string" && entry.command.includes("agent-inbox"))
        );
        if (filtered.length === existing.length) return false;
        if (filtered.length === 0) {
          delete data.session_start;
        } else {
          data.session_start = filtered;
        }
        writeJsonSafe(this.hookConfigPath, data, 0o600);
        return true;
      },
      isHookConfigured() {
        const existing = readJsonSafe(this.hookConfigPath).session_start;
        return (
          Array.isArray(existing) &&
          existing.some((entry) => typeof entry?.command === "string" && entry.command.includes("agent-inbox"))
        );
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

function getProcessParentMap() {
  try {
    const res = spawnSync("ps", ["-eo", "pid=,ppid="], {
      encoding: "utf8",
      timeout: 1000,
    });
    if (res.status !== 0 || !res.stdout) return null;
    const map = new Map();
    for (const line of res.stdout.split("\n")) {
      const m = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (m) map.set(Number(m[1]), Number(m[2]));
    }
    return map;
  } catch {
    return null;
  }
}

function resolveHookHandles(candidates) {
  if (candidates.length === 0) return [];

  const pidMap = getProcessParentMap();
  if (pidMap) {
    const hookAncestors = new Map();
    let cur = process.pid;
    for (let depth = 0; depth <= 12 && cur > 1; depth++) {
      if (hookAncestors.has(cur)) break;
      hookAncestors.set(cur, depth);
      cur = pidMap.get(cur) ?? 0;
    }

    const matched = [];
    for (const a of candidates) {
      const agentPpid = pidMap.get(a.pid);
      if (agentPpid && hookAncestors.has(agentPpid)) {
        matched.push({ name: a.name, depth: hookAncestors.get(agentPpid) });
      }
    }

    if (matched.length > 0) {
      const minDepth = Math.min(...matched.map((m) => m.depth));
      return matched.filter((m) => m.depth === minDepth).map((m) => m.name);
    }
  }

  // Only fall back to cwd matching when unambiguous; never block on a sibling session's unread.
  return candidates.length === 1 ? [candidates[0].name] : [];
}

function formatUnreadNotice(entries) {
  const sections = [];
  for (const { handle, messages } of entries) {
    const plural = messages.length === 1 ? "message" : "messages";
    const lines = [`[agent-inbox] ${messages.length} unread ${plural} for ${handle}:`];
    for (const m of messages) {
      const tag = m.to_name === "*" ? "broadcast" : m.priority === "urgent" ? "URGENT" : "dm";
      const subj = m.subject ? ` | ${m.subject}` : "";
      const preview = String(m.body ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      lines.push(`- [${tag}] from ${m.from_name} (${m.thread_id})${subj}: ${preview}`);
    }
    sections.push(lines.join("\n"));
  }
  sections.push("Call `inbox_check` to read full messages and mark them read.");
  return sections.join("\n");
}

export async function runHook(argv) {
  const flags = parseFlags(argv);
  let payload = {};
  try {
    const raw = (await readStdinText()).trim();
    if (raw) payload = JSON.parse(raw);
  } catch {
    // Ignore malformed or empty stdin; fail-open
  }

  const harness =
    (typeof flags.harness === "string" && flags.harness) ||
    (payload.hook_event_name ? "claude" : payload.hookEventName ? "agy" : null) ||
    process.env.AGENT_INBOX_HARNESS ||
    "agy";

  const event =
    (typeof flags.event === "string" && flags.event) ||
    payload.hookEventName ||
    payload.hook_event_name ||
    (harness === "claude" ? "UserPromptSubmit" : harness === "codex" ? "session_start" : "PreInvocation");

  const emptyResponse = () => {
    if (harness !== "codex") console.log("{}");
  };

  // Loop guards:
  // - Antigravity Stop: never continue again if continuationActive is already true
  if (harness === "agy" && event === "Stop" && payload.continuationActive === true) {
    emptyResponse();
    return;
  }
  // - Claude Code Stop: never block again if stop_hook_active is already true
  if (harness === "claude" && event === "Stop" && payload.stop_hook_active === true) {
    emptyResponse();
    return;
  }
  // - Antigravity PreInvocation: fires before every model call in a turn; skip intermediate steps unless requested
  if (
    harness === "agy" &&
    event === "PreInvocation" &&
    !flags["every-invocation"] &&
    typeof payload.invocationNum === "number" &&
    payload.invocationNum > 1
  ) {
    emptyResponse();
    return;
  }

  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) {
    emptyResponse();
    return;
  }

  const targetCwd = normalizePath(
    (typeof flags.cwd === "string" && flags.cwd) ||
      payload.cwd ||
      (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
      process.cwd()
  );

  let db;
  try {
    db = await openDatabase(dbPath);
    const session = createInboxSession(db, { autoRegister: false });

    let handles;
    if (typeof flags.name === "string" && flags.name.trim()) {
      handles = [flags.name.trim()];
    } else {
      const online = session.listAgents(false);
      const candidates = online.filter((a) => {
        if (a.harness !== harness) return false;
        if (!targetCwd) return true;
        return normalizePath(a.cwd) === targetCwd;
      });
      handles = resolveHookHandles(candidates);
    }

    const markRead = Boolean(flags["mark-read"]) && handles.length === 1;
    const entries = [];
    for (const handle of handles) {
      const messages = session.fetchMessages({
        forName: handle,
        includeRead: false,
        limit: 10,
        markRead,
      });
      if (messages.length > 0) {
        entries.push({ handle, messages });
      }
    }

    if (entries.length === 0) {
      emptyResponse();
      return;
    }

    const notice = formatUnreadNotice(entries);
    if (harness === "codex") {
      console.log(notice);
    } else if (harness === "claude") {
      if (event === "Stop") {
        console.log(JSON.stringify({ decision: "block", reason: notice }));
      } else {
        console.log(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: event,
              additionalContext: notice,
            },
          })
        );
      }
    } else if (event === "Stop") {
      console.log(JSON.stringify({ decision: "continue", reason: notice }));
    } else {
      console.log(
        JSON.stringify({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: notice,
              },
            },
          ],
        })
      );
    }
  } catch {
    // Always fail-open so a hook never blocks the host agent
    emptyResponse();
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors
    }
  }
}

export function listBundledSkills(skillsRoot = SKILLS_ROOT) {
  if (!existsSync(skillsRoot)) return [];
  return readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsRoot, entry.name, "SKILL.md")))
    .map((entry) => ({
      name: entry.name,
      srcDir: join(skillsRoot, entry.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function getHarnessSkillDirs(home, selectedHarnesses) {
  const sel = selectedHarnesses ? new Set(selectedHarnesses) : null;
  const candidates = [
    { key: "claude", root: join(home, ".claude"), dir: join(home, ".claude", "skills"), alwaysWhenDetected: true },
    { key: "codex", root: join(home, ".codex"), dir: join(home, ".codex", "skills"), alwaysWhenDetected: true },
    { key: "cursor", root: join(home, ".cursor"), dir: join(home, ".cursor", "skills"), alwaysWhenDetected: false },
    {
      key: "opencode",
      root: join(home, ".config", "opencode"),
      dir: join(home, ".config", "opencode", "skills"),
      alwaysWhenDetected: false,
    },
  ];
  return candidates.filter((c) => {
    if (sel && !sel.has(c.key)) return false;
    return c.alwaysWhenDetected ? existsSync(c.root) : existsSync(c.dir);
  });
}

function linkSkillToHarnessDir(home, canonicalDir, canonicalReal, harnessSkillsDir, skillName) {
  mkdirSync(harnessSkillsDir, { recursive: true });
  const dest = join(harnessSkillsDir, skillName);

  // Check if destination already exists (including broken symlinks via lstatSync)
  let stat = null;
  try {
    stat = lstatSync(dest);
  } catch {
    stat = null;
  }

  if (stat) {
    try {
      if (realpathSync(dest) === canonicalReal) {
        const target = stat.isSymbolicLink() ? readlinkSync(dest) : null;
        return { mode: stat.isSymbolicLink() ? "linked" : "canonical", dest, target };
      }
    } catch {
      // Broken symlink — fall through and recreate
    }
    if (stat.isSymbolicLink()) {
      unlinkSync(dest);
    } else {
      rmSync(dest, { recursive: true, force: true });
    }
  }

  const homeReal = normalizePath(home);
  const harnessParentReal = normalizePath(harnessSkillsDir);
  const expectedUnderHomeReal = resolve(homeReal, relative(resolve(home), resolve(harnessSkillsDir)));
  // If harnessSkillsDir itself resolves through a dotfiles symlink (e.g. ~/.claude/skills -> ~/dotfiles/claude/skills),
  // compute relative target against realpaths so the symlink resolves cleanly from its physical directory.
  const target =
    harnessParentReal !== expectedUnderHomeReal
      ? relative(harnessParentReal, canonicalReal)
      : relative(resolve(harnessSkillsDir), resolve(canonicalDir));

  try {
    symlinkSync(target, dest, "dir");
    return { mode: "linked", dest, target };
  } catch {
    cpSync(canonicalDir, dest, { recursive: true, force: true });
    return { mode: "copied", dest, target: null };
  }
}

export function installSkills({ home = homedir(), selectedHarnesses, skillsRoot = SKILLS_ROOT } = {}) {
  const skills = listBundledSkills(skillsRoot);
  const harnessDirs = getHarnessSkillDirs(home, selectedHarnesses);
  const results = [];

  for (const skill of skills) {
    const canonicalDir = join(home, ".agents", "skills", skill.name);
    mkdirSync(canonicalDir, { recursive: true });
    cpSync(skill.srcDir, canonicalDir, { recursive: true, force: true });
    const canonicalReal = normalizePath(canonicalDir);
    results.push({ skill: skill.name, mode: "canonical", dest: canonicalDir, target: null });

    for (const h of harnessDirs) {
      const res = linkSkillToHarnessDir(home, canonicalDir, canonicalReal, h.dir, skill.name);
      results.push({ skill: skill.name, harness: h.key, ...res });
    }
  }
  return results;
}

export function uninstallSkills({ home = homedir(), skillsRoot = SKILLS_ROOT } = {}) {
  const skills = listBundledSkills(skillsRoot);
  const removed = [];
  const allHarnessSkillDirs = [
    join(home, ".claude", "skills"),
    join(home, ".codex", "skills"),
    join(home, ".cursor", "skills"),
    join(home, ".config", "opencode", "skills"),
  ];

  for (const skill of skills) {
    const canonicalDir = join(home, ".agents", "skills", skill.name);
    const canonicalReal = existsSync(canonicalDir) ? normalizePath(canonicalDir) : null;

    for (const dir of allHarnessSkillDirs) {
      const dest = join(dir, skill.name);
      let stat = null;
      try {
        stat = lstatSync(dest);
      } catch {
        stat = null;
      }
      if (!stat) continue;

      if (stat.isSymbolicLink()) {
        let pointsToCanonical = false;
        try {
          pointsToCanonical = canonicalReal !== null && realpathSync(dest) === canonicalReal;
        } catch {
          // Broken symlink pointing at our skill name
          pointsToCanonical = readlinkSync(dest).includes(`skills/${skill.name}`);
        }
        if (pointsToCanonical) {
          unlinkSync(dest);
          removed.push({ skill: skill.name, dest, kind: "symlink" });
        }
      }
    }

    if (existsSync(canonicalDir)) {
      rmSync(canonicalDir, { recursive: true, force: true });
      removed.push({ skill: skill.name, dest: canonicalDir, kind: "canonical" });
    }
  }
  return removed;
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
    if (!flags["no-hooks"] && typeof spec.installHook === "function") {
      spec.installHook();
      console.log(`[ok] ${spec.label} hooks -> ${spec.hookConfigPath}`);
    }
  }

  if (!flags["no-skill"]) {
    const skillResults = installSkills({ selectedHarnesses: selected });
    for (const r of skillResults) {
      if (r.mode === "canonical") {
        console.log(`[ok] skill (${r.skill}) -> ${r.dest}`);
      } else if (r.mode === "linked") {
        console.log(`[ok] skill symlink (${r.harness}) -> ${r.dest} -> ${r.target}`);
      } else {
        console.log(`[ok] skill copy (${r.harness}) -> ${r.dest}`);
      }
    }
  }

  console.log("\nDone! Restart or open fresh agent sessions to connect to agent-inbox.");
}

export async function runStatus() {
  const home = homedir();
  const specs = getHarnessSpecs(home);
  const dbPath = resolveDbPath();
  console.log(`Database: ${dbPath}`);
  console.log("\nHarnesses:");
  for (const [key, spec] of Object.entries(specs)) {
    const status = spec.isConfigured()
      ? "configured"
      : existsSync(spec.detectDir)
        ? "detected (not configured)"
        : "not installed";
    const hookSuffix =
      typeof spec.isHookConfigured === "function"
        ? ` [hook: ${spec.isHookConfigured() ? "on" : "off"}]`
        : "";
    console.log(`  - ${key.padEnd(10)} ${status}${hookSuffix}`);
  }

  const skills = listBundledSkills();
  if (skills.length > 0) {
    console.log("\nSkills (canonical ~/.agents/skills):");
    for (const s of skills) {
      const canonical = join(home, ".agents", "skills", s.name, "SKILL.md");
      const linked = ["claude", "codex", "cursor", "opencode"]
        .map((k) => {
          const base = k === "opencode" ? join(home, ".config", "opencode", "skills") : join(home, `.${k}`, "skills");
          const p = join(base, s.name);
          try {
            const st = lstatSync(p);
            return st.isSymbolicLink() ? `${k}:symlink` : `${k}:dir`;
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      const state = existsSync(canonical) ? `installed${linked.length ? ` (${linked.join(", ")})` : ""}` : "not installed";
      console.log(`  - ${s.name.padEnd(14)} ${state}`);
    }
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
    if (typeof spec.uninstallHook === "function" && spec.uninstallHook()) {
      console.log(`[removed] ${spec.label} hook (${spec.hookConfigPath})`);
    }
  }
  if (!flags["keep-skill"]) {
    for (const r of uninstallSkills()) {
      console.log(`[removed] skill ${r.kind} (${r.dest})`);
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
