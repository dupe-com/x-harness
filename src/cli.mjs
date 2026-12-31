import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createInboxSession, recordHarnessPermissionMode, sleep } from "./core.mjs";
import {
  appendBoardEvent,
  getWorkstreamStatus,
  listAllWorkstreams,
  listBoardEvents,
  listWorkstreamSessions,
  renderStatusMarkdown,
  snoozeWorkstreamItem,
  submitHumanAnswer,
  updateWorkstreamStatus,
} from "./coord.mjs";
import { openDatabase, resolveDbPath } from "./db.mjs";
import { formatHandoffCandidates, listHandoffCandidates } from "./handoff-all.mjs";
import { ALL_TOOLS, createToolDispatcher } from "./mcp-server.mjs";
import {
  consumeAndFormatHandoffContext,
  evaluateMemoryBudget,
  findHandoffForCwd,
  formatMemorySessionContext,
  getMemoryInfo,
  linkProjectMemory,
  rotateHandoffPath,
} from "./memory.mjs";
import {
  formatPlainTriage,
  loadTriageData,
  runInteractiveTriage,
  tomorrowNine,
} from "./triage.mjs";
import { recordOrchAction, renderOrchDigest, runOrchCheck } from "./orch-gate.mjs";
import {
  buildLaunchPlan,
  ensureWorktree,
  executeLaunch,
  normalizeCanonicalCeiling,
  shellQuote,
} from "./launcher.mjs";
import { formatMigrationReport, migrateWorkstreamKeys } from "./migrate-keys.mjs";
import {
  BLOCKING_NOTIFICATION_TYPES,
  alertsEnabled,
  blockedAlertText,
  currentPane,
  hasBlockedMarker,
  paneContext,
  sendAlert,
  setBlockedMarker,
  setPaneState,
} from "./agent-alerts.mjs";
import { emitOsc7501 } from "./osc7501.mjs";
import { pollTrackedPrs } from "./pr-watch.mjs";
import { formatStatusLine } from "./statusline.mjs";
import { runSitrepCli } from "./sitrep.mjs";
import {
  findUnknownUpdateArgs,
  formatVersionBanner,
  runUpdateFlow,
  UPDATE_USAGE,
  writeInstallState,
} from "./update.mjs";
import { detectTerminalTarget } from "./wake.mjs";
import {
  bareNameShared,
  detectGitContext,
  detectTmuxTarget,
  groupAgentsByBucket,
  projectOf,
  requireWorkstreamKey,
  resolveWorkstreamKey,
  STATUS_BUCKET_LABELS,
  STATUS_BUCKET_ORDER,
} from "./workstream.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(__dirname, "..");
const BIN_PATH = resolve(PKG_ROOT, "bin", "x-harness.mjs");
const SKILLS_ROOT = resolve(PKG_ROOT, "skills");
const VSCODE_EXT_SRC = resolve(PKG_ROOT, "adapters", "vscode-wake");
const VSCODE_EXT_DIR_NAME = "dupe.x-harness-wake-0.1.0";
const VSCODE_EXT_MARKER = ".x-harness-managed";

function parseFlags(argv) {
  const flags = {};
  const positional = [];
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
    } else {
      positional.push(tok);
    }
  }
  flags._ = positional;
  return flags;
}

function getRuntimeInvocation() {
  return {
    command: process.execPath,
    args: [BIN_PATH, "serve"],
  };
}

function getHookCommand(harness, event) {
  const base = `${shellQuote(process.execPath)} ${shellQuote(BIN_PATH)} hook --harness ${harness}`;
  return event ? `${base} --event ${event}` : base;
}

const CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "Stop",
  "Notification",
  "PostToolUse",
  "PostToolUseFailure",
  "SessionEnd",
];
const CODEX_HOOK_EVENTS = ["SessionStart", "UserPromptSubmit", "Stop"];
const CLAUDE_BLOCKING_NOTIFICATION_MATCHER = "permission_prompt|elicitation_dialog|elicitation_url_dialog";

function isManagedHookCommand(cmd) {
  return typeof cmd === "string" && (cmd.includes("x-harness") || cmd.includes("agent-inbox"));
}

/**
 * A Claude hook event's matcher groups without x-harness's own commands. A group that
 * also holds someone else's command keeps that command; only groups left empty go.
 */
export function withoutManagedHooks(entries) {
  const out = [];
  for (const entry of entries) {
    if (!Array.isArray(entry?.hooks)) {
      out.push(entry);
      continue;
    }
    const kept = entry.hooks.filter((h) => !isManagedHookCommand(h?.command));
    if (kept.length === entry.hooks.length) out.push(entry);
    else if (kept.length > 0) out.push({ ...entry, hooks: kept });
  }
  return out;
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
        delete data.mcpServers["agent-inbox"];
        data.mcpServers["x-harness"] = {
          command,
          args,
          env: { X_HARNESS_HARNESS: "agy" },
        };
        writeJsonSafe(this.configPath, data, 0o600);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        const had = Boolean(data.mcpServers?.["x-harness"] || data.mcpServers?.["agent-inbox"]);
        if (!had) return false;
        delete data.mcpServers["x-harness"];
        delete data.mcpServers["agent-inbox"];
        writeJsonSafe(this.configPath, data, 0o600);
        return true;
      },
      isConfigured() {
        const s = readJsonSafe(this.configPath).mcpServers;
        return Boolean(s?.["x-harness"] || s?.["agent-inbox"]);
      },
      installHook() {
        const data = readJsonSafe(this.hookConfigPath);
        delete data["agent-inbox"];
        data["x-harness"] = {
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
          PreToolUse: [
            {
              matcher: "write_file|edit_file",
              hooks: [
                {
                  type: "command",
                  command: getHookCommand("agy", "PreToolUse"),
                  timeout: 5,
                },
              ],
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
        const had = Boolean(data["x-harness"] || data["agent-inbox"]);
        if (!had) return false;
        delete data["x-harness"];
        delete data["agent-inbox"];
        writeJsonSafe(this.hookConfigPath, data, 0o600);
        return true;
      },
      isHookConfigured() {
        const data = readJsonSafe(this.hookConfigPath);
        const entry = data["x-harness"] || data["agent-inbox"];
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
        delete data.mcpServers["agent-inbox"];
        data.mcpServers["x-harness"] = {
          command,
          args,
          env: { X_HARNESS_HARNESS: "claude" },
        };
        writeJsonSafe(this.configPath, data);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        const had = Boolean(data.mcpServers?.["x-harness"] || data.mcpServers?.["agent-inbox"]);
        if (!had) return false;
        delete data.mcpServers["x-harness"];
        delete data.mcpServers["agent-inbox"];
        writeJsonSafe(this.configPath, data);
        return true;
      },
      isConfigured() {
        const s = readJsonSafe(this.configPath).mcpServers;
        return Boolean(s?.["x-harness"] || s?.["agent-inbox"]);
      },
      installHook() {
        const data = readJsonSafe(this.hookConfigPath);
        data.hooks = data.hooks || {};
        const hookSpecs = [
          { event: "SessionStart", matcher: "" },
          { event: "UserPromptSubmit", matcher: "" },
          { event: "PreToolUse", matcher: "Write|Edit" },
          { event: "Stop", matcher: "" },
          // Attention state + alerts (agent-alerts.mjs): blocked on a prompt, back to
          // working once a tool runs, cleared when the session ends.
          { event: "Notification", matcher: CLAUDE_BLOCKING_NOTIFICATION_MATCHER },
          { event: "PostToolUse", matcher: "" },
          { event: "PostToolUseFailure", matcher: "" },
          { event: "SessionEnd", matcher: "" },
        ];
        for (const { event, matcher } of hookSpecs) {
          const existing = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
          const filtered = withoutManagedHooks(existing);
          filtered.push({
            matcher,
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
        let removed = false;
        for (const event of CLAUDE_HOOK_EVENTS) {
          const existing = data.hooks[event];
          if (!Array.isArray(existing)) continue;
          const filtered = withoutManagedHooks(existing);
          if (JSON.stringify(filtered) !== JSON.stringify(existing)) {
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
            (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => isManagedHookCommand(h?.command))
          );
        return (
          hasEvent("SessionStart") &&
          hasEvent("UserPromptSubmit") &&
          hasEvent("Stop") &&
          hasEvent("Notification") &&
          hasEvent("PostToolUse") &&
          hasEvent("PostToolUseFailure") &&
          hasEvent("SessionEnd")
        );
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
        const legacyRe = /\n?\[mcp_servers\.agent-inbox\][\s\S]*?(?=\n\[|\s*$)/g;
        const sectionRe = /\n?\[mcp_servers\.x-harness\][\s\S]*?(?=\n\[|\s*$)/g;
        const cleaned = existing.replace(legacyRe, "").replace(sectionRe, "").trimEnd();
        const argsToml = args.map((a) => JSON.stringify(a)).join(", ");
        const block = [
          "[mcp_servers.x-harness]",
          `command = ${JSON.stringify(command)}`,
          `args = [${argsToml}]`,
          'env = { X_HARNESS_HARNESS = "codex" }',
          "startup_timeout_sec = 15",
          "tool_timeout_sec = 120",
        ].join("\n");
        writeFileSync(this.configPath, `${cleaned ? `${cleaned}\n\n` : ""}${block}\n`, "utf8");
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const existing = readFileSync(this.configPath, "utf8");
        const re = /\n?\[mcp_servers\.(?:x-harness|agent-inbox)\][\s\S]*?(?=\n\[|\s*$)/g;
        if (!re.test(existing)) return false;
        writeFileSync(this.configPath, `${existing.replace(re, "").trimEnd()}\n`, "utf8");
        return true;
      },
      isConfigured() {
        if (!existsSync(this.configPath)) return false;
        return /\[mcp_servers\.(?:x-harness|agent-inbox)\]/.test(readFileSync(this.configPath, "utf8"));
      },
      installHook() {
        const data = readJsonSafe(this.hookConfigPath);
        data.hooks = data.hooks || {};
        for (const event of CODEX_HOOK_EVENTS) {
          const existing = Array.isArray(data.hooks[event]) ? data.hooks[event] : [];
          const filtered = withoutManagedHooks(existing);
          filtered.push({
            matcher: "",
            hooks: [
              {
                type: "command",
                command: getHookCommand("codex", event),
                timeout: 5,
              },
            ],
          });
          data.hooks[event] = filtered;
        }
        // Clean up legacy top-level `session_start` array written by older x-harness versions.
        if (Array.isArray(data.session_start)) {
          const keptLegacy = data.session_start.filter((entry) => !isManagedHookCommand(entry?.command));
          if (keptLegacy.length === 0) delete data.session_start;
          else data.session_start = keptLegacy;
        }
        writeJsonSafe(this.hookConfigPath, data, 0o600);
      },
      uninstallHook() {
        if (!existsSync(this.hookConfigPath)) return false;
        const data = readJsonSafe(this.hookConfigPath);
        let removed = false;
        if (data.hooks && typeof data.hooks === "object") {
          for (const event of CODEX_HOOK_EVENTS) {
            const existing = data.hooks[event];
            if (!Array.isArray(existing)) continue;
            const filtered = withoutManagedHooks(existing);
            if (JSON.stringify(filtered) !== JSON.stringify(existing)) {
              removed = true;
              if (filtered.length === 0) delete data.hooks[event];
              else data.hooks[event] = filtered;
            }
          }
          if (Object.keys(data.hooks).length === 0) delete data.hooks;
        }
        if (Array.isArray(data.session_start)) {
          const filtered = data.session_start.filter((entry) => !isManagedHookCommand(entry?.command));
          if (filtered.length !== data.session_start.length) {
            removed = true;
            if (filtered.length === 0) delete data.session_start;
            else data.session_start = filtered;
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
            (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => isManagedHookCommand(h?.command))
          );
        return CODEX_HOOK_EVENTS.every((event) => hasEvent(event));
      },
    },
    opencode: {
      label: "OpenCode",
      detectDir: join(home, ".config", "opencode"),
      configPath: join(home, ".config", "opencode", "opencode.json"),
      install() {
        const data = readJsonSafe(this.configPath);
        data.mcp = data.mcp || {};
        delete data.mcp["agent-inbox"];
        data.mcp["x-harness"] = {
          type: "local",
          command: [command, ...args],
          environment: { X_HARNESS_HARNESS: "opencode" },
          enabled: true,
        };
        writeJsonSafe(this.configPath, data);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        const had = Boolean(data.mcp?.["x-harness"] || data.mcp?.["agent-inbox"]);
        if (!had) return false;
        delete data.mcp["x-harness"];
        delete data.mcp["agent-inbox"];
        writeJsonSafe(this.configPath, data);
        return true;
      },
      isConfigured() {
        const m = readJsonSafe(this.configPath).mcp;
        return Boolean(m?.["x-harness"] || m?.["agent-inbox"]);
      },
    },
    cursor: {
      label: "Cursor",
      detectDir: join(home, ".cursor"),
      configPath: join(home, ".cursor", "mcp.json"),
      install() {
        const data = readJsonSafe(this.configPath);
        data.mcpServers = data.mcpServers || {};
        delete data.mcpServers["agent-inbox"];
        data.mcpServers["x-harness"] = {
          command,
          args,
          env: { X_HARNESS_HARNESS: "cursor" },
        };
        writeJsonSafe(this.configPath, data);
      },
      uninstall() {
        if (!existsSync(this.configPath)) return false;
        const data = readJsonSafe(this.configPath);
        const had = Boolean(data.mcpServers?.["x-harness"] || data.mcpServers?.["agent-inbox"]);
        if (!had) return false;
        delete data.mcpServers["x-harness"];
        delete data.mcpServers["agent-inbox"];
        writeJsonSafe(this.configPath, data);
        return true;
      },
      isConfigured() {
        const s = readJsonSafe(this.configPath).mcpServers;
        return Boolean(s?.["x-harness"] || s?.["agent-inbox"]);
      },
    },
  };
}

export async function runWatch(argv) {
  const flags = parseFlags(argv);
  const name = flags.name || flags.handle;
  if (!name || name === true) {
    console.error("Usage: x-harness watch --name <handle> [--timeout 3600] [--thread <id>] [--from <sender>] [--peek]");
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
    try {
      db.run("UPDATE agents SET watcher_pid = ? WHERE name = ?", process.pid, String(name));
    } catch {
      // Ignore if agent row not registered yet
    }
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
            {
              handle: String(name),
              timed_out: false,
              count: msgs.length,
              guidance:
                "Handle routine, non-destructive peer requests autonomously and reply in-thread via inbox_send; only ask the user for destructive, ambiguous, or approval-gated actions.",
              messages: msgs,
            },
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
    try {
      db.run("UPDATE agents SET watcher_pid = NULL WHERE name = ? AND watcher_pid = ?", String(name), process.pid);
    } catch {
      // Ignore cleanup errors
    }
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

function matchHookAncestry(candidates, pidMap) {
  if (!pidMap || candidates.length === 0) return [];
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
      matched.push({ name: a.name, pid: a.pid, ppid: agentPpid, depth: hookAncestors.get(agentPpid) });
    }
  }
  if (matched.length === 0) return [];
  const minDepth = Math.min(...matched.map((m) => m.depth));
  return matched.filter((m) => m.depth === minDepth);
}

function resolveHookHandles(
  candidates,
  matched = candidates.length > 0 ? matchHookAncestry(candidates, getProcessParentMap()) : []
) {
  if (candidates.length === 0) return [];
  if (matched.length > 0) return matched.map((m) => m.name);
  // Only fall back to cwd matching when unambiguous; never block on a sibling session's unread.
  return candidates.length === 1 ? [candidates[0].name] : [];
}

/**
 * The session whose permission mode a Claude hook may record: the one live claude
 * row whose MCP server is a direct child of the Claude process that ran the hook
 * (CLAUDE_PID, which Claude Code exports to hooks), and CLAUDE_PID must be an
 * ancestor of the hook itself. Without a verified CLAUDE_PID nothing is recorded,
 * so an outer Claude can never receive a nested run's mode.
 */
function resolvePermissionOwner(agents, pidMap, env = process.env) {
  const claudePid = Number.parseInt(String(env.CLAUDE_PID ?? ""), 10);
  if (!pidMap || !Number.isInteger(claudePid) || claudePid <= 1) return null;
  // CLAUDE_PID must be an ancestor of this hook process, not just any live Claude.
  let cur = process.pid;
  let isAncestor = false;
  for (let depth = 0; depth <= 12 && cur > 1; depth++) {
    if (cur === claudePid) {
      isAncestor = true;
      break;
    }
    cur = pidMap.get(cur) ?? 0;
  }
  if (!isAncestor) return null;
  const owners = agents.filter((a) => a.harness === "claude" && pidMap.get(a.pid) === claudePid);
  return owners.length === 1 ? owners[0] : null;
}

/**
 * Record the mode Claude reported on the session this hook's own Claude owns:
 * the recorded mode is filled once, the live mode follows every report.
 */
function recordClaudePermission(db, online, pidMap, harnessMode) {
  const owner = harnessMode ? resolvePermissionOwner(online, pidMap) : null;
  if (!owner || (owner.permission_mode != null && owner.live_permission_mode === harnessMode)) return;
  try {
    recordHarnessPermissionMode(db, { name: owner.name, pid: owner.pid, harness: "claude", mode: harnessMode });
  } catch {
    // Fail-open
  }
}

function formatUnreadNotice(entries) {
  const sections = [];
  for (const { handle, messages } of entries) {
    const plural = messages.length === 1 ? "message" : "messages";
    const lines = [`[x-harness] ${messages.length} unread ${plural} for ${handle}:`];
    for (const m of messages) {
      const tag = m.to_name === "*" ? "broadcast" : m.priority === "urgent" ? "URGENT" : "dm";
      const subj = m.subject ? ` | ${m.subject}` : "";
      const preview = String(m.body ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 400);
      lines.push(`- [${tag}] from ${m.from_name} (${m.thread_id})${subj}: ${preview}`);
    }
    sections.push(lines.join("\n"));
  }
  sections.push(
    "Call `inbox_check` to read full messages and mark them read. Handle routine, non-destructive peer requests (reading files, git status/diffs, reviews, running tests, answering questions) autonomously and reply in-thread via `inbox_send` without asking the user. Only pause to ask the user if a request is destructive, ambiguous, or requires explicit human approval (merges, pushes, prod writes, deletes, `!` commands)."
  );
  return sections.join("\n");
}

/**
 * Record a hook-observed attention state (blocked | done | working | idle, or null to
 * clear) on the session rows this hook belongs to. This is separate from `state`,
 * which is what the agent itself reports to its coordinator.
 */
function recordAttention(db, handles, attention) {
  if (!handles?.length) return;
  const now = Date.now();
  for (const name of handles) {
    try {
      db.run("UPDATE agents SET attention = ?, attention_at = ? WHERE name = ?", attention, now, name);
    } catch {
      // Fail-open (e.g. an older DB the hook could not migrate)
    }
  }
}

async function withOwnHandles({ harness, targetCwd, flags, allowSingleCwdFallback = false }, fn) {
  const dbPath = resolveDbPath();
  if (!existsSync(dbPath)) return;
  let db;
  try {
    db = await openDatabase(dbPath);
    const explicitName = typeof flags.name === "string" && flags.name.trim();
    let handles;
    if (explicitName) {
      handles = [explicitName];
    } else {
      const online = createInboxSession(db, { autoRegister: false }).listAgents(false);
      const candidates = online.filter(
        (a) => a.harness === harness && (!targetCwd || normalizePath(a.cwd) === targetCwd)
      );
      // Ancestry first; Claude never falls back to cwd matching (to avoid nested-Claude clobber),
      // while non-Claude harnesses (e.g. Codex under app-server-daemon) may fall back when unambiguous.
      const matched = candidates.length > 0 ? matchHookAncestry(candidates, getProcessParentMap()) : [];
      handles =
        matched.length > 0
          ? matched.map((m) => m.name)
          : allowSingleCwdFallback && candidates.length === 1
            ? [candidates[0].name]
            : [];
    }
    fn(db, handles);
  } catch {
    // Fail-open
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore
    }
  }
}

/** True when this hook runs in tmux but belongs to a Claude nested in another session's pane. */
function isNestedInTmux(pane) {
  return Boolean(process.env.TMUX && process.env.TMUX_PANE) && !pane;
}

/**
 * Claude Code events that only move the session's attention state:
 *   Notification (permission prompt / MCP input dialog)       -> blocked, and alert
 *   PostToolUse / PostToolUseFailure while blocked (approved) -> working
 *   SessionEnd                                                -> cleared
 */
async function handleAttentionEvent({ harness, event, payload, flags, targetCwd }) {
  const app = harness || "x-harness";
  const sessionId = payload.session_id;
  const isPostTool = event === "PostToolUse" || event === "PostToolUseFailure";
  // Every tool call lands here: one stat() decides there is nothing to do.
  if (isPostTool && !hasBlockedMarker(sessionId)) return;
  if (event === "Notification" && !BLOCKING_NOTIFICATION_TYPES.has(payload.notification_type)) return;

  const pane = currentPane();
  if (isNestedInTmux(pane)) return;

  if (event === "Notification") {
    const isPermission = payload.notification_type === "permission_prompt";
    setBlockedMarker(sessionId, true);
    setPaneState(pane, "blocked");
    emitOsc7501({
      state: "blocked",
      kind: isPermission ? "permission" : "question",
      app,
      msg: payload.message || undefined,
    });
    if (alertsEnabled()) sendAlert(pane, blockedAlertText(payload), { force: true });
    await withOwnHandles({ harness, targetCwd, flags }, (db, handles) => recordAttention(db, handles, "blocked"));
    return;
  }
  if (isPostTool) {
    setBlockedMarker(sessionId, false);
    setPaneState(pane, "working");
    emitOsc7501({ state: "working", app });
    await withOwnHandles({ harness, targetCwd, flags }, (db, handles) => recordAttention(db, handles, "working"));
    return;
  }
  if (event === "SessionEnd") {
    setBlockedMarker(sessionId, false);
    setPaneState(pane, null);
    emitOsc7501({ state: "clear", app });
    await withOwnHandles({ harness, targetCwd, flags }, (db, handles) => recordAttention(db, handles, null));
  }
}

/**
 * How a finished turn should look: "idle" when someone is looking at the pane right
 * now (active pane of an attached session's active window), otherwise "done", which
 * stays until the pane is looked at (tmux focus hooks / the iTerm tab-color script).
 * null: a nested Claude in another session's pane, which must not change anything.
 */
function finishedTurnState() {
  const pane = currentPane();
  if (isNestedInTmux(pane)) return { pane: null, state: null };
  if (!pane) return { pane: null, state: "done" };
  return { pane, state: paneContext(pane)?.seen ? "idle" : "done" };
}

function applyFinishedTurn({ pane, state }) {
  if (!pane || !state) return;
  setPaneState(pane, state);
  if (state === "done" && alertsEnabled()) sendAlert(pane, "finished", { force: false });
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
    process.env.X_HARNESS_HARNESS ||
    process.env.AGENT_INBOX_HARNESS ||
    "agy";

  const event =
    (typeof flags.event === "string" && flags.event) ||
    payload.hookEventName ||
    payload.hook_event_name ||
    (harness === "claude" ? "UserPromptSubmit" : harness === "codex" ? "SessionStart" : "PreInvocation");

  if (
    harness === "claude" &&
    (event === "Notification" || event === "PostToolUse" || event === "PostToolUseFailure" || event === "SessionEnd")
  ) {
    const attnCwd = normalizePath(
      (typeof flags.cwd === "string" && flags.cwd) || payload.cwd || process.cwd()
    );
    try {
      await handleAttentionEvent({ harness, event, payload, flags, targetCwd: attnCwd });
    } catch {
      // Fail-open
    }
    console.log("{}");
    return;
  }

  // PreToolUse: dual Claude/Agy MEMORY.md index budget guard (no DB needed)
  if (event === "PreToolUse") {
    try {
      const check = evaluateMemoryBudget({ harness, payload });
      if (!check.allowed) {
        if (harness === "claude") {
          process.stderr.write(`${check.reason}\n`);
          process.exit(2);
        }
        console.log(JSON.stringify({ decision: "deny", reason: check.reason }));
        return;
      }
    } catch {
      // Fail-open
    }
    console.log(harness === "claude" ? "{}" : JSON.stringify({ decision: "allow" }));
    return;
  }

  const emptyResponse = () => {
    if (harness !== "codex") console.log("{}");
  };

  // Loop guards:
  if (harness === "agy" && event === "Stop" && payload.continuationActive === true) {
    await withOwnHandles(
      {
        harness,
        targetCwd: normalizePath(
          (typeof flags.cwd === "string" && flags.cwd) ||
            payload.cwd ||
            (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
            process.cwd()
        ),
        flags,
        allowSingleCwdFallback: true,
      },
      (db, handles) => recordAttention(db, handles, "idle")
    );
    emptyResponse();
    return;
  }
  if (harness === "codex" && event === "Stop" && payload.stop_hook_active === true) {
    await withOwnHandles(
      {
        harness,
        targetCwd: normalizePath((typeof flags.cwd === "string" && flags.cwd) || payload.cwd || process.cwd()),
        flags,
        allowSingleCwdFallback: true,
      },
      (db, handles) => recordAttention(db, handles, "idle")
    );
    emptyResponse();
    return;
  }
  if (harness === "claude" && event === "Stop" && payload.stop_hook_active === true) {
    // Skip the inbox notice to avoid a Stop loop, but still record a mode switch.
    setBlockedMarker(payload.session_id, false);
    const loopTurn = finishedTurnState();
    applyFinishedTurn(loopTurn);
    if (loopTurn.state) {
      await withOwnHandles(
        { harness, targetCwd: normalizePath(payload.cwd || process.cwd()), flags },
        (db, handles) => recordAttention(db, handles, loopTurn.state)
      );
    }
    const loopMode = !flags.name ? normalizeCanonicalCeiling(payload.permission_mode) : null;
    const loopDbPath = loopMode ? resolveDbPath() : null;
    if (loopDbPath && existsSync(loopDbPath)) {
      let db;
      try {
        db = await openDatabase(loopDbPath);
        const online = createInboxSession(db, { autoRegister: false }).listAgents(false);
        recordClaudePermission(db, online, getProcessParentMap(), loopMode);
      } catch {
        // Fail-open
      } finally {
        try {
          db?.close();
        } catch {
          // Ignore
        }
      }
    }
    emptyResponse();
    return;
  }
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

  const targetCwd = normalizePath(
    (typeof flags.cwd === "string" && flags.cwd) ||
      payload.cwd ||
      (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
      process.cwd()
  );

  const notices = [];
  let userBanner = null;
  const isSessionStart = event === "SessionStart" || event === "session_start";

  // 1a. SessionStart cross-harness memory injection (for agy & codex; Claude loads native MEMORY.md)
  if (isSessionStart && harness !== "claude" && !flags["no-memory"]) {
    try {
      const memCtx = formatMemorySessionContext({ cwd: targetCwd });
      if (memCtx) notices.push(memCtx);
    } catch {
      // Fail-open
    }
  }

  // 1b. SessionStart unified cross-harness handoff pickup (~/.agents/handoffs -> ~/.claude/handoffs)
  // Shares `.picked-up` mtime markers with pickup.sh / agy-handoff-pickup.sh so double-injection cannot occur.
  if (isSessionStart && !flags["no-handoff"]) {
    try {
      const sourceKind = String(payload.source || payload.start_reason || "startup");
      const sessionName =
        (typeof flags["session-name"] === "string" && flags["session-name"].trim()) ||
        (typeof payload.session_name === "string" && payload.session_name.trim()) ||
        (typeof payload.sessionName === "string" && payload.sessionName.trim()) ||
        null;
      const handoff = consumeAndFormatHandoffContext({
        cwd: targetCwd,
        sessionName,
        sourceKind,
      });
      if (handoff) {
        notices.push(handoff.context);
        userBanner = handoff.banner;
      }
    } catch {
      // Fail-open
    }
  }

  // Attention state for Claude Code turns (agent-alerts.mjs)
  if (harness === "claude" && (event === "Stop" || event === "UserPromptSubmit")) {
    setBlockedMarker(payload.session_id, false);
  }
  const finishedTurn = harness === "claude" && event === "Stop" ? finishedTurnState() : null;
  const attentionPane = harness === "claude" ? currentPane() : null;
  const nestedClaude = harness === "claude" && isNestedInTmux(attentionPane);

  // 2. Unread inbox messages
  const dbPath = resolveDbPath();
  if (existsSync(dbPath)) {
    let db;
    try {
      db = await openDatabase(dbPath);
      const session = createInboxSession(db, { autoRegister: false });

      let handles;
      let online = [];
      let pidMap = null;
      const explicitName = typeof flags.name === "string" && flags.name.trim();
      // Claude Code reports the live permission mode on UserPromptSubmit/Stop (not SessionStart).
      const harnessMode =
        harness === "claude" && !explicitName ? normalizeCanonicalCeiling(payload.permission_mode) : null;
      let attentionHandles = [];
      let matchedAgents = [];
      if (explicitName) {
        handles = [explicitName];
        attentionHandles = handles;
      } else {
        online = session.listAgents(false);
        const candidates = online.filter((a) => {
          if (a.harness !== harness) return false;
          if (!targetCwd) return true;
          return normalizePath(a.cwd) === targetCwd;
        });
        if (candidates.length > 0 || harnessMode) pidMap = getProcessParentMap();
        const matched = matchHookAncestry(candidates, pidMap);
        handles = resolveHookHandles(candidates, matched);
        attentionHandles =
          matched.length > 0
            ? matched.map((m) => m.name)
            : harness !== "claude" && handles.length === 1
              ? handles
              : [];
        const byName = new Map(candidates.map((c) => [c.name, c]));
        matchedAgents = attentionHandles.map((n) => byName.get(n)).filter(Boolean);
      }

      // Only for the session owned by this hook's own Claude process (never --name).
      recordClaudePermission(db, online, pidMap, harnessMode);

      // Backfill tmux_target or native terminal_target when an MCP server could not see
      // terminal env vars at startup (e.g. Codex running under app-server-daemon) while
      // its hook runs inside the session's terminal.
      if (!nestedClaude && attentionHandles.length === 1) {
        const handle = attentionHandles[0];
        const known = matchedAgents[0];
        if (process.env.TMUX) {
          const needsBackfill = known
            ? !known.tmux_target
            : !db.get("SELECT tmux_target FROM agents WHERE name = ?", handle)?.tmux_target;
          if (needsBackfill) {
            const detected = detectTmuxTarget();
            if (detected) {
              try {
                db.run(
                  "UPDATE agents SET tmux_target = ? WHERE name = ? AND tmux_target IS NULL",
                  detected,
                  handle
                );
              } catch {
                // Fail-open
              }
            }
          }
        } else {
          const rowTargets = known
            ? { tmux_target: known.tmux_target, terminal_target: known.terminal_target }
            : db.get("SELECT tmux_target, terminal_target FROM agents WHERE name = ?", handle);
          if (rowTargets && !rowTargets.tmux_target && !rowTargets.terminal_target) {
            const detectedTerm = detectTerminalTarget({ cwd: targetCwd });
            if (detectedTerm) {
              try {
                db.run(
                  "UPDATE agents SET terminal_target = ? WHERE name = ? AND terminal_target IS NULL",
                  detectedTerm,
                  handle
                );
              } catch {
                // Fail-open
              }
            }
          }
        }
      }

      const markRead = Boolean(flags["mark-read"]) && handles.length === 1;
      const isStop = event === "Stop";
      const markSurfaced =
        (event === "PreInvocation" || event === "UserPromptSubmit") && handles.length === 1;
      const entries = [];
      for (const handle of handles) {
        const messages = session.fetchMessages({
          forName: handle,
          includeRead: false,
          unsurfacedOnly: isStop,
          limit: 10,
          markRead,
          markSurfaced,
        });
        if (messages.length > 0) {
          entries.push({ handle, messages });
        }
      }

      if (entries.length > 0) {
        notices.push(formatUnreadNotice(entries));
      }

      if (!nestedClaude && attentionHandles.length > 0) {
        const attention = isSessionStart
          ? "idle"
          : event === "UserPromptSubmit" || event === "PreInvocation"
            ? "working"
            : event === "Stop"
              ? entries.length > 0
                ? "working"
                : harness === "claude"
                  ? finishedTurn?.state
                  : "idle"
              : null;
        if (attention) recordAttention(db, attentionHandles, attention);
      }
    } catch {
      // Fail-open
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  const hasUnreadNotice = notices.length > 0;
  if (nestedClaude) {
    // A Claude nested in another session's pane: leave that pane's signals alone.
  } else if (isSessionStart) {
    emitOsc7501({ state: "idle", app: harness || "x-harness" });
    if (harness === "claude") setPaneState(attentionPane, "idle");
  } else if (event === "PreInvocation" || event === "UserPromptSubmit") {
    emitOsc7501({ state: "working", app: harness || "x-harness" });
    if (harness === "claude") setPaneState(attentionPane, "working");
  } else if (event === "Stop") {
    emitOsc7501(
      hasUnreadNotice
        ? { state: "blocked", kind: "question", app: harness || "x-harness", msg: "Unread x-harness messages" }
        : { state: finishedTurn?.state || "idle", app: harness || "x-harness" }
    );
    // An unread notice makes Claude continue (decision: block), so the turn is not over.
    if (finishedTurn && !hasUnreadNotice) applyFinishedTurn(finishedTurn);
  }

  if (notices.length === 0) {
    emptyResponse();
    return;
  }

  const combined = notices.join("\n\n---\n\n");
  if (harness === "codex") {
    if (event === "Stop") {
      console.log(JSON.stringify({ decision: "block", reason: combined }));
    } else {
      const hookEventName = isSessionStart ? "SessionStart" : event;
      console.log(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName,
            additionalContext: combined,
          },
        })
      );
    }
  } else if (harness === "claude") {
    if (event === "Stop") {
      console.log(JSON.stringify({ decision: "block", reason: combined }));
    } else {
      console.log(
        JSON.stringify({
          ...(userBanner ? { systemMessage: userBanner } : {}),
          hookSpecificOutput: {
            hookEventName: event,
            additionalContext: combined,
            ...(userBanner ? { systemMessage: userBanner } : {}),
          },
        })
      );
    }
  } else if (event === "Stop") {
    console.log(JSON.stringify({ decision: "continue", reason: combined }));
  } else {
    console.log(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: combined,
              ...(userBanner ? { metadata: { user_markdown: userBanner } } : {}),
            },
          },
        ],
      })
    );
  }
}

export async function runMemory(argv) {
  const flags = parseFlags(argv);
  const action = flags._[0] || "status";
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();

  switch (action) {
    case "path": {
      const info = getMemoryInfo({ cwd });
      console.log(info.active_dir);
      break;
    }
    case "link": {
      const res = linkProjectMemory({ cwd });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`[ok] repo: ${res.repo_id}`);
        console.log(`[ok] canonical: ${res.canonical_dir}`);
        console.log(`[ok] claude symlink (${res.status}): ${res.claude_memory_path} -> ${res.target ?? res.canonical_dir}`);
        if (res.migrated.length > 0) {
          console.log(`[ok] migrated ${res.migrated.length} file(s):`);
          for (const m of res.migrated) {
            console.log(`  - ${m.from} -> ${m.to}${m.collision ? " (preserved collision)" : ""}`);
          }
        }
      }
      break;
    }
    case "status":
    default: {
      const info = getMemoryInfo({ cwd });
      if (flags.json) {
        const { index_content: _omit, ...summary } = info;
        console.log(JSON.stringify(summary, null, 2));
      } else {
        console.log(`Repo ID:    ${info.repo_id}`);
        console.log(`Canonical:  ${info.canonical_dir}`);
        console.log(`Active dir: ${info.active_dir} (source: ${info.source})`);
        console.log(`MEMORY.md:  ${info.index_path ? `${info.index_lines} lines / ${info.index_bytes} bytes` : "not found"}`);
        console.log(`Topics:     ${info.topic_files.length ? info.topic_files.join(", ") : "none"}`);
        console.log(`Claude dir: ${info.claude_memory_path} [${info.claude_link_status}]`);
      }
      break;
    }
  }
}

export async function runHandoff(argv) {
  const flags = parseFlags(argv);
  const action = flags._[0] || "status";
  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const sessionName = typeof flags.name === "string" ? flags.name : null;

  // Which live lanes should hand off (the Orchestrator's `/handoff all`). Exits 1 on a partial
  // list, so it is never mistaken for the whole inventory.
  if (action === "candidates") {
    let registered = [];
    let registeredFailed = false;
    try {
      // Read-only: an inventory must not create the database or change its tables. No database
      // means nobody has registered.
      const db = await openDatabase(resolveDbPath(), { readOnly: true });
      if (db) {
        try {
          registered = listWorkstreamSessions(db, {}).sessions;
        } finally {
          db.close();
        }
      }
    } catch {
      registeredFailed = true;
    }
    const result = listHandoffCandidates({ registered, registeredFailed });
    console.log(flags.json ? JSON.stringify(result, null, 2) : formatHandoffCandidates(result));
    if (result.incomplete) process.exitCode = 1;
    return;
  }

  if (action === "path" && flags.rotate) {
    const res = rotateHandoffPath({ cwd, sessionName });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (!res.ok) {
      console.error(
        `Shared directory ${res.cwd} requires a session name (--name <name>) so handoffs do not collide across unrelated sessions.`
      );
      process.exit(1);
    }
    console.log(res.path);
    return;
  }

  const found = findHandoffForCwd({ cwd, sessionName });

  if (action === "path") {
    if (found) console.log(found.path);
    return;
  }
  if (flags.json) {
    console.log(JSON.stringify(found ?? { found: false }, null, 2));
    return;
  }
  if (!found) {
    console.log(`No handoff note found for ${cwd} (checked ~/.agents/handoffs and ~/.claude/handoffs).`);
    return;
  }
  const state = found.consumed ? "picked up" : found.expired ? "expired" : found.fresh ? "fresh" : "stale";
  console.log(`Handoff: ${found.path} (${state}, ${found.age_minutes}m ago) — ${found.title}`);
}

// Harnesses a skill can stay out of. Only Claude Code is known (by a live probe) to see a skill
// solely through the link x-harness makes. agy and Codex read ~/.agents/skills directly, and
// Cursor/OpenCode are unverified, so skipping them could not be promised.
export const SKIPPABLE_SKILL_HARNESSES = ["claude"];

// Reads `x-harness-skip: claude, cursor` from a SKILL.md's frontmatter (usually nested under
// `metadata:`). Returns the harnesses to leave out and any values that cannot be honoured.
export function parseSkillSkip(skillMdText) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skillMdText || "");
  if (!fm) return { skip: [], invalid: [] };
  const line = /^[ \t]*x-harness-skip:[ \t]*(.*)$/m.exec(fm[1]);
  if (!line) return { skip: [], invalid: [] };
  const values = line[1]
    .replace(/(^|[ \t])#.*$/, "")
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/^["']|["']$/g, "")
    .split(/[\s,]+/)
    .map((v) => v.replace(/^["']|["']$/g, "").trim().toLowerCase())
    .filter(Boolean);
  const skip = [];
  const invalid = [];
  for (const v of values) {
    if (SKIPPABLE_SKILL_HARNESSES.includes(v)) {
      if (!skip.includes(v)) skip.push(v);
    } else {
      invalid.push(v);
    }
  }
  return { skip, invalid };
}

export function listBundledSkills(skillsRoot = SKILLS_ROOT) {
  if (!existsSync(skillsRoot)) return [];
  return readdirSync(skillsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsRoot, entry.name, "SKILL.md")))
    .map((entry) => {
      const srcDir = join(skillsRoot, entry.name);
      const { skip, invalid } = parseSkillSkip(readFileSync(join(srcDir, "SKILL.md"), "utf8"));
      return { name: entry.name, srcDir, skipHarnesses: skip, invalidSkip: invalid };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// x-harness writes this file into every folder it copies (when a symlink can't be made), so a
// later install knows the folder is its own and can replace it without a backup.
const SKILL_COPY_MARKER = ".x-harness-copy";

// The shared folder ~/.agents/skills/<name> gets its own marker. A user who copies that folder by
// hand into a harness folder must not carry over a sign that x-harness may delete the copy.
const SHARED_SKILL_MARKER = ".x-harness-shared";
const SKILL_MARKERS = new Set([SKILL_COPY_MARKER, SHARED_SKILL_MARKER]);

function isXHarnessCopy(dir) {
  return existsSync(join(dir, SKILL_COPY_MARKER));
}

// A real folder already sitting where a link should go is moved here, never deleted: it may be
// an older copy-install, or a skill the user wrote themselves under the same name.
function backupSkillDir(home, harnessKey, dest, skillName) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupDir = join(home, ".agents", "skill-backups", harnessKey);
  mkdirSync(backupDir, { recursive: true });
  const backup = join(backupDir, `${skillName}-${stamp}`);
  try {
    renameSync(dest, backup);
  } catch {
    cpSync(dest, backup, { recursive: true });
    rmSync(dest, { recursive: true, force: true });
  }
  return backup;
}

// Relative paths of the regular files under `dir`, leaving out x-harness's marker files.
function listSkillFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const rel = prefix ? join(prefix, entry.name) : entry.name;
    if (!prefix && SKILL_MARKERS.has(entry.name)) continue;
    if (entry.isDirectory()) out.push(...listSkillFiles(dir, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

// The marker in the shared folder doubles as a manifest: the files x-harness wrote there, one per
// line. Other tools may add files to the same folder (the handoff skill's pickup.sh, which a
// SessionStart hook runs), so x-harness only ever removes files on this list.
function readSharedManifest(dir) {
  try {
    return readFileSync(join(dir, SHARED_SKILL_MARKER), "utf8")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith("#"));
  } catch {
    return null;
  }
}

function sameFile(a, b) {
  try {
    return readFileSync(a).equals(readFileSync(b));
  } catch {
    return false;
  }
}

// The full path of `rel` under `dir`, or null when it escapes `dir` or passes through a symlink below
// `dir`. A user may replace a folder x-harness wrote with a link to their own files; writing or
// deleting through that link would change files outside ~/.agents/skills.
function skillPathInside(dir, rel) {
  const root = resolve(dir);
  const full = resolve(root, rel);
  const relPath = relative(root, full);
  if (!relPath || relPath.startsWith("..")) return null;
  let current = root;
  for (const part of relPath.split(/[\\/]/).slice(0, -1)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return null;
    } catch {
      break;
    }
  }
  return full;
}

// What sits at `full` now, without following a symlink: "file", "missing" or "other".
function entryKind(full) {
  try {
    return lstatSync(full).isFile() ? "file" : "other";
  } catch {
    return "missing";
  }
}

// Remove the file `rel` under `dir`, then any folders it leaves empty. Paths that escape `dir` or
// pass through a symlink, and entries that are no longer plain files, are left alone.
function removeSkillFile(dir, rel) {
  const full = skillPathInside(dir, rel);
  if (!full || entryKind(full) !== "file") return;
  rmSync(full, { force: true });
  let parent = dirname(full);
  while (parent !== resolve(dir)) {
    try {
      if (readdirSync(parent).length > 0) break;
      rmSync(parent, { recursive: true, force: true });
    } catch {
      break;
    }
    parent = dirname(parent);
  }
}

function copySkillDirToBackup(home, harnessKey, dir, skillName) {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup = join(home, ".agents", "skill-backups", harnessKey, `${skillName}-${stamp}`);
  mkdirSync(dirname(backup), { recursive: true });
  cpSync(dir, backup, { recursive: true });
  return backup;
}

// Write the bundled skill into the shared folder ~/.agents/skills/<name>. agy and Codex users often
// keep their own skills there under common names such as `ship`, and other tools add files to
// x-harness's folders. So: files x-harness wrote last time (the manifest) are refreshed, and ones
// the bundle dropped are removed; other files are left alone. When there is no manifest and a
// bundled file would overwrite different content, the folder is first copied to
// ~/.agents/skill-backups/agents/. It is copied, not moved, so scripts in it keep working.
function writeSharedSkill(home, srcDir, canonicalDir, skillName) {
  const bundled = listSkillFiles(srcDir);
  let backedUp = null;
  let stat = null;
  try {
    stat = statSync(canonicalDir);
  } catch {
    stat = null;
  }
  if (stat && !stat.isDirectory()) {
    backedUp = backupSkillDir(home, "agents", canonicalDir, skillName);
  } else if (stat) {
    const manifest = readSharedManifest(canonicalDir);
    if (manifest) {
      for (const rel of manifest) {
        if (!bundled.includes(rel)) removeSkillFile(canonicalDir, rel);
      }
    } else if (bundled.some((rel) => existsSync(join(canonicalDir, rel)) && !sameFile(join(canonicalDir, rel), join(srcDir, rel)))) {
      backedUp = copySkillDirToBackup(home, "agents", canonicalDir, skillName);
    }
  }
  mkdirSync(canonicalDir, { recursive: true });
  const written = [];
  for (const rel of bundled) {
    const full = skillPathInside(canonicalDir, rel);
    if (!full || entryKind(full) === "other") continue;
    mkdirSync(dirname(full), { recursive: true });
    copyFileSync(join(srcDir, rel), full);
    written.push(rel);
  }
  writeFileSync(
    join(canonicalDir, SHARED_SKILL_MARKER),
    `# Files x-harness init wrote here; it replaces or removes only these.\n${written.join("\n")}\n`,
  );
  return backedUp;
}

// Uninstall from the shared folder: remove the files x-harness wrote, and the folder if nothing
// else is left. A folder with no manifest is left alone: x-harness can't tell its files from the
// user's, even when the bytes match. Returns true when the folder is gone.
function removeSharedSkill(canonicalDir) {
  const manifest = readSharedManifest(canonicalDir);
  if (!manifest) return false;
  for (const rel of manifest) removeSkillFile(canonicalDir, rel);
  rmSync(join(canonicalDir, SHARED_SKILL_MARKER), { force: true });
  try {
    if (readdirSync(canonicalDir).length > 0) return false;
  } catch {
    return true;
  }
  rmSync(canonicalDir, { recursive: true, force: true });
  return true;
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

function linkSkillToHarnessDir(home, canonicalDir, canonicalReal, harnessSkillsDir, skillName, harnessKey, symlink = symlinkSync) {
  mkdirSync(harnessSkillsDir, { recursive: true });
  const dest = join(harnessSkillsDir, skillName);
  let backedUp = null;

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
    } else if (isXHarnessCopy(dest)) {
      // x-harness's own earlier copy (symlinks failed last time): refresh it, no backup needed.
      rmSync(dest, { recursive: true, force: true });
    } else {
      backedUp = backupSkillDir(home, harnessKey, dest, skillName);
    }
  }

  const homeReal = normalizePath(home);
  const harnessParentReal = normalizePath(harnessSkillsDir);
  const expectedUnderHomeReal = resolve(homeReal, relative(resolve(home), resolve(harnessSkillsDir)));
  const target =
    harnessParentReal !== expectedUnderHomeReal
      ? relative(harnessParentReal, canonicalReal)
      : relative(resolve(harnessSkillsDir), resolve(canonicalDir));

  try {
    symlink(target, dest, "dir");
    return { mode: "linked", dest, target, backedUp };
  } catch {
    cpSync(canonicalDir, dest, {
      recursive: true,
      force: true,
      filter: (src) => !SKILL_MARKERS.has(relative(canonicalDir, src)),
    });
    writeFileSync(join(dest, SKILL_COPY_MARKER), "Copied by x-harness init; safe to replace.\n");
    return { mode: "copied", dest, target: null, backedUp };
  }
}

// For a harness a skill skips: take away a link or copy x-harness made earlier (the skill's list
// may have changed since), and leave anything else alone. Returns { removedLink, stillVisible }:
// stillVisible names a folder that will keep showing the skill to that harness.
function unlinkSkippedSkill(harnessSkillsDir, skillName, canonicalReal) {
  const dest = join(harnessSkillsDir, skillName);
  let stat = null;
  try {
    stat = lstatSync(dest);
  } catch {
    return { removedLink: null, stillVisible: null };
  }
  let real = null;
  try {
    real = realpathSync(dest);
  } catch {
    real = null;
  }
  if (stat.isSymbolicLink() && real === canonicalReal) {
    unlinkSync(dest);
    return { removedLink: dest, stillVisible: null };
  }
  if (!stat.isSymbolicLink() && real === canonicalReal) {
    // The harness's skills folder is itself the shared folder: nothing to unlink, and the
    // harness sees the skill anyway.
    return { removedLink: null, stillVisible: dest };
  }
  if (!stat.isSymbolicLink() && isXHarnessCopy(dest)) {
    rmSync(dest, { recursive: true, force: true });
    return { removedLink: dest, stillVisible: null };
  }
  return { removedLink: null, stillVisible: dest };
}

// `symlink` is replaceable so tests can force the copy fallback.
export function installSkills({ home = homedir(), selectedHarnesses, skillsRoot = SKILLS_ROOT, symlink = symlinkSync } = {}) {
  const skills = listBundledSkills(skillsRoot);
  const harnessDirs = getHarnessSkillDirs(home, selectedHarnesses);
  const results = [];

  for (const skill of skills) {
    const canonicalDir = join(home, ".agents", "skills", skill.name);
    const sharedBackup = writeSharedSkill(home, skill.srcDir, canonicalDir, skill.name);
    const canonicalReal = normalizePath(canonicalDir);
    results.push({ skill: skill.name, mode: "canonical", dest: canonicalDir, target: null, backedUp: sharedBackup });

    for (const bad of skill.invalidSkip || []) {
      results.push({
        skill: skill.name,
        mode: "skip-ignored",
        harness: bad,
        dest: null,
        target: null,
        reason:
          bad === "agy" || bad === "codex"
            ? `${bad} reads ~/.agents/skills directly, so it cannot be skipped`
            : `"${bad}" can't be skipped (can skip: ${SKIPPABLE_SKILL_HARNESSES.join(", ")})`,
      });
    }

    for (const h of harnessDirs) {
      if ((skill.skipHarnesses || []).includes(h.key)) {
        const { removedLink, stillVisible } = unlinkSkippedSkill(h.dir, skill.name, canonicalReal);
        results.push({
          skill: skill.name,
          harness: h.key,
          mode: "skipped",
          dest: join(h.dir, skill.name),
          target: null,
          removedLink,
          stillVisible,
        });
        continue;
      }
      const res = linkSkillToHarnessDir(home, canonicalDir, canonicalReal, h.dir, skill.name, h.key, symlink);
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
          pointsToCanonical = readlinkSync(dest).includes(`skills/${skill.name}`);
        }
        if (pointsToCanonical) {
          unlinkSync(dest);
          removed.push({ skill: skill.name, dest, kind: "symlink" });
        }
      } else if (stat.isDirectory() && isXHarnessCopy(dest)) {
        rmSync(dest, { recursive: true, force: true });
        removed.push({ skill: skill.name, dest, kind: "copy" });
      }
    }

    let sharedStat = null;
    try {
      sharedStat = statSync(canonicalDir);
    } catch {
      sharedStat = null;
    }
    if (sharedStat?.isDirectory()) {
      const gone = removeSharedSkill(canonicalDir);
      removed.push({ skill: skill.name, dest: canonicalDir, kind: gone ? "canonical" : "kept" });
    }
  }
  return removed;
}

export function installVsCodeWakeExtension({ home = homedir(), srcDir = VSCODE_EXT_SRC } = {}) {
  const results = [];
  if (!existsSync(srcDir)) return results;
  const targets = [
    { editor: "vscode", root: join(home, ".vscode"), extDir: join(home, ".vscode", "extensions") },
    { editor: "cursor", root: join(home, ".cursor"), extDir: join(home, ".cursor", "extensions") },
  ];
  for (const t of targets) {
    if (!existsSync(t.root)) continue;
    const dest = join(t.extDir, VSCODE_EXT_DIR_NAME);
    mkdirSync(t.extDir, { recursive: true });
    cpSync(srcDir, dest, { recursive: true, force: true });
    writeFileSync(join(dest, VSCODE_EXT_MARKER), "managed by x-harness\n", "utf8");
    results.push({ editor: t.editor, dest, status: "installed" });
  }
  return results;
}

export function uninstallVsCodeWakeExtension({ home = homedir() } = {}) {
  const removed = [];
  const targets = [
    { editor: "vscode", dest: join(home, ".vscode", "extensions", VSCODE_EXT_DIR_NAME) },
    { editor: "cursor", dest: join(home, ".cursor", "extensions", VSCODE_EXT_DIR_NAME) },
  ];
  for (const t of targets) {
    if (!existsSync(join(t.dest, VSCODE_EXT_MARKER))) continue;
    rmSync(t.dest, { recursive: true, force: true });
    removed.push(t);
  }
  return removed;
}

export function installCliShim({ home = homedir(), binPath = BIN_PATH, pathEnv = process.env.PATH || "" } = {}) {
  const localBin = join(home, ".local", "bin");
  const inPath = pathEnv.split(":").some((p) => p && normalizePath(p) === normalizePath(localBin));
  if (!existsSync(localBin) && !inPath) {
    return { status: "skipped_no_dir", dest: join(localBin, "x-harness"), target: binPath };
  }
  mkdirSync(localBin, { recursive: true });
  const dest = join(localBin, "x-harness");
  const binReal = normalizePath(binPath);

  let stat = null;
  try {
    stat = lstatSync(dest);
  } catch {
    stat = null;
  }

  if (stat) {
    if (stat.isSymbolicLink()) {
      try {
        if (realpathSync(dest) === binReal) {
          return { status: "already_linked", dest, target: binPath };
        }
      } catch {
        // Broken symlink
      }
      const existingTarget = readlinkSync(dest);
      if (!existingTarget.includes("x-harness")) {
        return { status: "skipped_conflict", dest, target: existingTarget };
      }
      unlinkSync(dest);
    } else {
      return { status: "skipped_conflict", dest, target: null };
    }
  }

  try {
    chmodSync(binPath, 0o755);
  } catch {
    // Ignore on non-POSIX or read-only
  }
  symlinkSync(binPath, dest);
  return { status: "linked", dest, target: binPath };
}

export function uninstallCliShim({ home = homedir(), binPath = BIN_PATH } = {}) {
  const dest = join(home, ".local", "bin", "x-harness");
  let stat = null;
  try {
    stat = lstatSync(dest);
  } catch {
    return null;
  }
  if (!stat.isSymbolicLink()) return null;
  const binReal = normalizePath(binPath);
  let owned = false;
  try {
    owned = realpathSync(dest) === binReal;
  } catch {
    owned = readlinkSync(dest).includes("x-harness");
  }
  if (!owned) return null;
  unlinkSync(dest);
  return { dest };
}

export function installStatusLine({ home = homedir(), selectedHarnesses = ["agy"], force = false } = {}) {
  const cmd = `${shellQuote(process.execPath)} ${shellQuote(BIN_PATH)} statusline`;
  const targets = {
    agy: {
      detectDir: join(home, ".gemini", "antigravity-cli"),
      settingsPath: join(home, ".gemini", "antigravity-cli", "settings.json"),
    },
    claude: {
      detectDir: join(home, ".claude"),
      settingsPath: join(home, ".claude", "settings.json"),
    },
  };

  const results = [];
  for (const key of selectedHarnesses) {
    const t = targets[key];
    if (!t) continue;
    if (!existsSync(t.detectDir) && !existsSync(t.settingsPath)) continue;
    const data = readJsonSafe(t.settingsPath);
    const existingCmd = data.statusLine?.command;
    const isManaged = typeof existingCmd === "string" && existingCmd.includes("x-harness") && existingCmd.includes("statusline");
    if (existingCmd && !isManaged && !force) {
      results.push({ harness: key, status: "preserved_existing", path: t.settingsPath, command: existingCmd });
      continue;
    }
    data.statusLine = {
      type: "command",
      command: cmd,
    };
    writeJsonSafe(t.settingsPath, data, 0o600);
    results.push({ harness: key, status: isManaged ? "updated" : "installed", path: t.settingsPath, command: cmd });
  }
  return results;
}

export async function runStatusLine(argv) {
  const flags = parseFlags(argv);
  const sub = flags._[0];
  if (sub === "install") {
    const selected =
      typeof flags.only === "string"
        ? flags.only.split(",").map((s) => s.trim()).filter(Boolean)
        : ["agy"];
    const results = installStatusLine({ selectedHarnesses: selected, force: Boolean(flags.force) });
    if (results.length === 0) {
      console.log("No supported harness settings directory found (~/.gemini/antigravity-cli or ~/.claude).");
      return;
    }
    for (const r of results) {
      if (r.status === "preserved_existing") {
        console.log(`[kept] ${r.harness} statusLine already set (${r.command}); pass --force to replace.`);
      } else {
        console.log(`[ok] ${r.harness} statusLine (${r.status}) -> ${r.path}`);
      }
    }
    return;
  }

  let payload = {};
  try {
    const raw = (await readStdinText()).trim();
    if (raw) payload = JSON.parse(raw);
  } catch {
    // Fail-open
  }

  let unreadCount = 0;
  try {
    const dbPath = resolveDbPath();
    const targetCwd = normalizePath(
      payload.cwd ||
        payload.workspace?.current_dir ||
        (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) ||
        ""
    );
    if (targetCwd && existsSync(dbPath)) {
      const db = await openDatabase(dbPath);
      try {
        const session = createInboxSession(db, { autoRegister: false });
        const online = session.listAgents(false).filter((a) => normalizePath(a.cwd) === targetCwd);
        const handles = resolveHookHandles(online);
        if (handles.length === 1) {
          const match = online.find((a) => a.name === handles[0]);
          unreadCount = Number(match?.unread_count || 0);
        }
      } finally {
        db.close();
      }
    }
  } catch {
    // Fail-open
  }

  const includeSitrep = Boolean(flags.brief || process.env.X_HARNESS_SITREP === "1");
  const out = formatStatusLine(payload, { unreadCount, includeSitrep, binPath: BIN_PATH });
  if (out) process.stdout.write(out);
}

export async function runSitrep(argv) {
  const flags = parseFlags(argv);
  const sub = flags._[0] || "list";
  runSitrepCli(sub, flags, { binPath: BIN_PATH });
}

function fmtHhMm(ms) {
  if (!ms) return "--:--";
  const d = new Date(Number(ms));
  if (Number.isNaN(d.getTime())) return "--:--";
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function computeMessageReceiptStatus(row) {
  if (row.read_at) return { code: "READ", label: `READ ${fmtHhMm(row.read_at)}` };
  if (row.surfaced_at) return { code: "SURFACED", label: `SURFACED ${fmtHhMm(row.surfaced_at)}` };
  if (row.recipient_last_nudged_at && Number(row.recipient_last_nudged_at) >= Number(row.created_at || 0)) {
    return { code: "NUDGED", label: `NUDGED ${fmtHhMm(row.recipient_last_nudged_at)}` };
  }
  return { code: "UNREAD", label: "UNREAD" };
}

export function listRecentMessages(db, { limit = 25, agent = null, afterId = 0 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Number(limit) || 25));
  const params = [];
  const clauses = [];
  if (afterId > 0) {
    clauses.push("m.id > ?");
    params.push(afterId);
  }
  if (agent) {
    clauses.push("(m.from_name = ? OR m.to_name = ?)");
    params.push(agent, agent);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const sql = `
    SELECT m.id, m.thread_id, m.from_name, m.to_name, m.subject, m.body, m.priority,
           m.created_at, m.surfaced_at, m.read_at,
           a.last_nudged_at AS recipient_last_nudged_at
      FROM messages m
      LEFT JOIN agents a ON a.name = m.to_name
      ${where}
     ORDER BY m.id DESC
     LIMIT ?
  `;
  params.push(safeLimit);
  const rows = db.all(sql, ...params).reverse();
  return rows.map((r) => {
    const status = computeMessageReceiptStatus(r);
    return {
      ...r,
      status: status.code,
      status_label: status.label,
      created_iso: r.created_at ? new Date(r.created_at).toISOString() : null,
    };
  });
}

export function formatMessageReceiptLine(row, { color = process.stdout.isTTY } = {}) {
  const idStr = `#${row.id}`.padStart(4);
  const sentStr = fmtHhMm(row.created_at);
  const route = `${row.from_name} -> ${row.to_name}`;
  const statusPadded = String(row.status_label || row.status).padEnd(14);
  let statusDisp = statusPadded;
  if (color) {
    if (row.status === "READ") statusDisp = `\x1b[32m${statusPadded}\x1b[0m`;
    else if (row.status === "SURFACED") statusDisp = `\x1b[36m${statusPadded}\x1b[0m`;
    else if (row.status === "NUDGED") statusDisp = `\x1b[33m${statusPadded}\x1b[0m`;
    else statusDisp = `\x1b[1;31m${statusPadded}\x1b[0m`;
  }
  const rawPreview = row.subject ? `${row.subject}: ${row.body || ""}` : row.body || "";
  const preview = rawPreview.replace(/\s+/g, " ").trim().slice(0, 72);
  return `${idStr}  ${sentStr}  ${statusDisp}  ${route}  |  ${preview}`;
}

export async function runMessages(argv) {
  const flags = parseFlags(argv);
  const limit = Number(flags.limit || flags.n || 25);
  const agent = typeof flags.agent === "string" ? flags.agent : null;
  const follow = Boolean(flags.follow || flags.f);
  const asJson = Boolean(flags.json);
  const dbPath = resolveDbPath();

  if (!existsSync(dbPath)) {
    if (asJson) console.log(JSON.stringify({ count: 0, messages: [] }, null, 2));
    else console.log("No x-harness messages yet (database not created).");
    return;
  }

  const db = await openDatabase(dbPath);
  try {
    const initial = listRecentMessages(db, { limit, agent });
    if (asJson && !follow) {
      console.log(JSON.stringify({ count: initial.length, messages: initial }, null, 2));
      return;
    }
    if (!initial.length && !follow) {
      console.log("No messages found.");
      return;
    }
    const seenStatus = new Map();
    for (const row of initial) {
      seenStatus.set(row.id, row.status_label);
      console.log(asJson ? JSON.stringify(row) : formatMessageReceiptLine(row));
    }
    if (!follow) return;

    while (true) {
      await sleep(1000);
      const latest = listRecentMessages(db, { limit: Math.max(limit, 50), agent });
      for (const row of latest) {
        const prev = seenStatus.get(row.id);
        if (prev !== row.status_label) {
          seenStatus.set(row.id, row.status_label);
          console.log(asJson ? JSON.stringify(row) : formatMessageReceiptLine(row));
        }
      }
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
      } else if (r.mode === "skipped") {
        console.log(
          `[skip] skill (${r.skill}) not linked for ${r.harness}${r.removedLink ? ` (removed old install ${r.removedLink})` : ""}`,
        );
        if (r.stillVisible) {
          console.log(`[warn] skill (${r.skill}) ${r.harness} still sees a folder x-harness didn't make: ${r.stillVisible}`);
        }
      } else if (r.mode === "skip-ignored") {
        console.log(`[warn] skill (${r.skill}) x-harness-skip: ${r.reason}`);
      } else if (r.mode === "linked") {
        console.log(`[ok] skill symlink (${r.harness}) -> ${r.dest} -> ${r.target}`);
      } else {
        console.log(`[ok] skill copy (${r.harness}) -> ${r.dest}`);
      }
      if (r.backedUp) {
        console.log(`[ok] kept the folder that was there: ${r.backedUp}`);
      }
    }
  }

  if (!flags["no-bin"]) {
    const shim = installCliShim();
    if (shim.status === "linked" || shim.status === "already_linked") {
      console.log(`[ok] cli -> ${shim.dest} -> ${shim.target}`);
    }
  }

  if (!flags["no-vscode-ext"]) {
    for (const r of installVsCodeWakeExtension()) {
      console.log(`[ok] ${r.editor} wake extension -> ${r.dest} (reload window to activate)`);
    }
  }

  if (!flags["no-statusline"] && selected.includes("agy")) {
    const slResults = installStatusLine({
      selectedHarnesses: ["agy"],
      force: Boolean(flags["force-statusline"]),
    });
    for (const r of slResults) {
      if (r.status === "installed" || r.status === "updated") {
        console.log(`[ok] ${r.harness} statusLine -> ${r.path}`);
      }
    }
  }

  writeInstallState({ pkgRoot: PKG_ROOT });
  console.log("\nDone! Restart or open fresh agent sessions to connect to x-harness.");
}

export function runVersion() {
  console.log(formatVersionBanner({ pkgRoot: PKG_ROOT }));
}

export async function runUpdate(argv = []) {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    console.log(UPDATE_USAGE);
    return;
  }
  const unknown = findUnknownUpdateArgs(argv);
  if (unknown.length > 0) {
    console.error(`Unknown argument(s) for update: ${unknown.join(", ")}\n\n${UPDATE_USAGE}`);
    process.exit(2);
  }
  const flags = parseFlags(argv);
  const home = homedir();
  const res = await runUpdateFlow(flags, {
    pkgRoot: PKG_ROOT,
    home,
    harnessSpecs: getHarnessSpecs(home),
  });
  if (res.exitCode !== 0) {
    process.exit(res.exitCode);
  }
}

export async function runStatus() {
  const home = homedir();
  const specs = getHarnessSpecs(home);
  const dbPath = resolveDbPath();
  console.log(`Version:  ${formatVersionBanner({ pkgRoot: PKG_ROOT })}`);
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
      const skipNote = s.skipHarnesses?.length ? ` [skips ${s.skipHarnesses.join(", ")}]` : "";
      console.log(`  - ${s.name.padEnd(16)} ${state}${skipNote}`);
    }
  }

  try {
    const mem = getMemoryInfo({ cwd: process.cwd(), home });
    console.log(
      `\nMemory (${mem.repo_id}): ${mem.index_path ? `${mem.index_lines}L / ${mem.topic_files.length} topics (${mem.source})` : "none"} [claude: ${mem.claude_link_status}]`
    );
  } catch {
    // Non-fatal
  }

  if (existsSync(dbPath)) {
    const db = await openDatabase(dbPath);
    const session = createInboxSession(db, { autoRegister: false });
    const agents = session.listAgents(false);
    console.log(`\nOnline agents (${agents.length}):`);
    if (agents.length === 0) {
      console.log("  (none)");
    } else {
      const buckets = groupAgentsByBucket(agents);
      for (const key of STATUS_BUCKET_ORDER) {
        const list = buckets[key];
        if (!list.length) continue;
        console.log(`  [${STATUS_BUCKET_LABELS[key]}] (${list.length})`);
        for (const a of list) {
          const wsBadge = a.workstream ? `${a.workstream_emoji ?? "◆"} ${a.workstream} ` : "";
          const roleTag = a.role && a.role !== "solo" ? `, role=${a.role}` : "";
          const stateTag = a.state && a.state !== "idle" ? `, state=${a.state}` : "";
          const attnTag =
            a.attention && a.attention !== "idle" && a.attention !== a.state
              ? `, hook=${a.attention}`
              : "";
          const wakeTag = a.watcher_active
            ? ", wake=watch"
            : a.tmux_target
              ? ""
              : a.terminal_kind
                ? `, wake=${a.terminal_kind}`
                : ", no-wake";
          const prTag = a.pr_url ? ` [${a.pr_url}]` : "";
          const note = a.state_note || a.summary;
          console.log(
            `    - ${wsBadge}${a.name} (${a.harness}${roleTag}${stateTag}${attnTag}${wakeTag}, branch=${a.branch ?? "-"}, unread=${a.unread_count})${prTag}${
              note ? ` — ${note}` : ""
            }`
          );
        }
      }
    }
    const streams = listAllWorkstreams(db);
    if (streams.length > 0) {
      console.log(`\nWorkstreams (${streams.length}):`);
      for (const s of streams) {
        const owner = s.owner_agent ? `${s.owner_agent}${s.owner_online ? "" : " (offline)"}` : "unassigned";
        const parts = [];
        if (s.counts.broken) parts.push(`${s.counts.broken} broken`);
        if (s.counts.waiting) parts.push(`${s.counts.waiting} waiting`);
        if (s.counts.in_flight) parts.push(`${s.counts.in_flight} in_flight`);
        if (s.counts.queued) parts.push(`${s.counts.queued} queued`);
        if (s.counts.done) parts.push(`${s.counts.done} done`);
        console.log(`  - ${s.emoji || "◆"} ${s.name.padEnd(12)} coord=${owner}${parts.length ? ` [${parts.join(", ")}]` : ""}`);
      }
    }
    db.close();
  }
}

const MIGRATE_KEYS_USAGE = `Usage: x-harness migrate-keys [--dry-run] [--db <path>] [--json]

Renames bare workstream names (frag) to <project>/<ws> keys (dupe-com/frag) in every table.
  --dry-run    print old -> new keys and change nothing
  --db <path>  the database file (default: this machine's x-harness database)
  --json       machine-readable output`;

export async function runMigrateKeys(argv) {
  if (argv.includes("--help") || argv.includes("-h") || argv[0] === "help") {
    console.log(MIGRATE_KEYS_USAGE);
    return;
  }
  // Anything unexpected (`--db=<path>`, `--dry-run=true`, a typo) must never fall through to a
  // real migration of the default (live) database.
  const known = new Set(["--dry-run", "--db", "--json"]);
  const unknown = argv.filter((a, i) => a.startsWith("-") ? !known.has(a) : argv[i - 1] !== "--db");
  if (unknown.length) {
    console.error(`Unknown argument(s): ${unknown.join(" ")}\n\n${MIGRATE_KEYS_USAGE}`);
    process.exit(2);
  }
  const flags = parseFlags(argv);
  if (flags.db !== undefined && typeof flags.db !== "string") {
    console.error("--db needs a path.");
    process.exit(2);
  }
  const dryRun = Boolean(flags["dry-run"]);
  const dbPath = typeof flags.db === "string" ? flags.db : resolveDbPath();
  if (!existsSync(dbPath)) {
    console.error(`No database at ${dbPath}.`);
    process.exit(2);
  }
  const db = await openDatabase(dbPath);
  try {
    const res = migrateWorkstreamKeys(db, { dryRun });
    if (flags.json) {
      console.log(JSON.stringify({ db_path: dbPath, ...res }, null, 2));
    } else {
      console.log(`Database: ${dbPath}`);
      console.log(formatMigrationReport(res));
    }
  } finally {
    db.close();
  }
}

export async function runCoord(argv) {
  const flags = parseFlags(argv);
  const [sub = "status", ...rest] = flags._;
  const db = await openDatabase(resolveDbPath());
  // A bare name resolves to its one `<project>/<ws>` key, or takes this folder's project.
  const cliWs = (v) => {
    if (!v) return null;
    const cwd = process.cwd();
    return requireWorkstreamKey(db, v, { project: projectOf(cwd, detectGitContext(cwd).gitCommonDir) });
  };

  try {
    if (sub === "status") {
      const ws = cliWs(rest[0] || (typeof flags.workstream === "string" ? flags.workstream : null));
      if (!ws) {
        const streams = listAllWorkstreams(db);
        if (flags.json) {
          console.log(JSON.stringify({ workstreams: streams }, null, 2));
          return;
        }
        if (streams.length === 0) {
          console.log("No workstreams recorded yet.");
          return;
        }
        for (const s of streams) {
          const owner = s.owner_agent ? `${s.owner_agent}${s.owner_online ? "" : " (offline)"}` : "unassigned";
          console.log(
            `${s.emoji || "◆"} ${s.name.padEnd(12)} coord=${owner} waiting=${s.counts.waiting} broken=${s.counts.broken} in_flight=${s.counts.in_flight} queued=${s.counts.queued} done=${s.counts.done}`
          );
        }
        return;
      }

      const status = getWorkstreamStatus(db, ws);
      if (flags.json) {
        console.log(JSON.stringify(status, null, 2));
        return;
      }
      console.log(renderStatusMarkdown(status).trimEnd());
      return;
    }

    if (sub === "upsert") {
      const ws = cliWs(rest[0] || (typeof flags.workstream === "string" ? flags.workstream : null));
      if (!ws) {
        console.error("Usage: x-harness coord upsert <workstream> --id <id> --section <sec> --text <text> [--progressed] [--pushed]");
        process.exit(2);
      }
      const status = updateWorkstreamStatus(db, {
        workstream: ws,
        actor: typeof flags.actor === "string" ? flags.actor : "cli",
        upsert: [
          {
            id: flags.id,
            section: flags.section,
            text: flags.text,
            progressed: Boolean(flags.progressed),
            pushed: Boolean(flags.pushed),
            move_from_section: typeof flags["move-from"] === "string" ? flags["move-from"] : undefined,
          },
        ],
        statusPath: typeof flags["status-path"] === "string" ? flags["status-path"] : undefined,
        boardPath: typeof flags["board-path"] === "string" ? flags["board-path"] : undefined,
      });
      console.log(flags.json ? JSON.stringify(status, null, 2) : renderStatusMarkdown(status).trimEnd());
      return;
    }

    if (sub === "remove") {
      const ws = cliWs(rest[0] || (typeof flags.workstream === "string" ? flags.workstream : null));
      const id = typeof flags.id === "string" ? flags.id : rest[1];
      if (!ws || !id) {
        console.error("Usage: x-harness coord remove <workstream> --id <id> [--section <sec>]");
        process.exit(2);
      }
      const status = updateWorkstreamStatus(db, {
        workstream: ws,
        actor: typeof flags.actor === "string" ? flags.actor : "cli",
        remove: [{ id, ...(typeof flags.section === "string" ? { section: flags.section } : {}) }],
      });
      console.log(flags.json ? JSON.stringify(status, null, 2) : renderStatusMarkdown(status).trimEnd());
      return;
    }

    if (sub === "board") {
      const ws = cliWs(rest[0] || (typeof flags.workstream === "string" ? flags.workstream : null));
      if (typeof flags.append === "string") {
        if (!ws) {
          console.error("Usage: x-harness coord board <workstream> --append <text> [--kind note|decision|report|routed|answer|handback]");
          process.exit(2);
        }
        const ev = appendBoardEvent(db, {
          workstream: ws,
          actor: typeof flags.actor === "string" ? flags.actor : "cli",
          kind: typeof flags.kind === "string" ? flags.kind : "note",
          body: flags.append,
        });
        console.log(flags.json ? JSON.stringify(ev, null, 2) : `[${ev.id}] ${ev.created_iso} [${ev.kind}] ${ev.actor}: ${ev.body}`);
        return;
      }

      const events = listBoardEvents(db, {
        workstream: ws || undefined,
        kind: typeof flags.kind === "string" ? flags.kind : undefined,
        limit: flags.limit ? Number(flags.limit) : 50,
      });
      if (flags.json) {
        console.log(JSON.stringify({ workstream: ws, count: events.length, events }, null, 2));
        return;
      }
      if (events.length === 0) {
        console.log("No board events.");
        return;
      }
      for (const e of events) {
        console.log(`${e.created_iso} [${e.workstream}/${e.kind}] ${e.actor}: ${e.body}`);
      }
      return;
    }

    if (sub === "sessions") {
      const ws = cliWs(rest[0] || (typeof flags.workstream === "string" ? flags.workstream : null));
      const data = listWorkstreamSessions(db, {
        workstream: ws || undefined,
        includeOffline: Boolean(flags.all),
      });
      if (flags.json) {
        console.log(JSON.stringify(data, null, 2));
        return;
      }
      console.log(`Sessions${ws ? ` (${data.emoji || "◆"} ${ws})` : ""}: ${data.count}`);
      for (const s of data.sessions) {
        const wait = s.waiting && s.waiting.tone !== "none" ? ` · ${s.waiting.text}` : "";
        const pr = s.pr_url ? ` [${s.pr_url}]` : "";
        const note = s.state_note || s.summary;
        const mode =
          s.permission_mode || s.live_permission_mode
            ? `, mode=${s.permission_mode || "-"}/live=${s.live_permission_mode || "-"}`
            : "";
        console.log(
          `  - ${s.name} (${s.harness}, role=${s.role}, state=${s.state}${mode}${s.online ? "" : ", offline"}, unread=${s.unread_count})${pr}${wait}${note ? ` — ${note}` : ""}`
        );
      }
      return;
    }

    console.error(`Unknown coord subcommand: ${sub}. Expected: status, upsert, remove, board, sessions.`);
    process.exit(2);
  } finally {
    db.close();
  }
}

export async function runTriage(argv) {
  const flags = parseFlags(argv);
  const [sub, ...rest] = flags._;
  const workstream = typeof flags.workstream === "string" ? flags.workstream : undefined;
  const db = await openDatabase(resolveDbPath());

  if (sub === "answer") {
    try {
      const [ws, itemId, answer, ...replyParts] = rest;
      if (!ws || !itemId || !answer) {
        console.error("Usage: x-harness triage answer <workstream> <item-id> <yes|no|done|reply> [reply text...]");
        process.exit(2);
      }
      const res = submitHumanAnswer(db, {
        workstream: ws,
        itemId,
        answer,
        replyText: replyParts.length ? replyParts.join(" ") : typeof flags.text === "string" ? flags.text : undefined,
        by: typeof flags.by === "string" ? flags.by : "triage",
      });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (sub === "snooze") {
    try {
      const [ws, itemId] = rest;
      if (!ws || !itemId) {
        console.error("Usage: x-harness triage snooze <workstream> <item-id> [--clear]");
        process.exit(2);
      }
      const until = flags.clear ? null : tomorrowNine(Date.now());
      const res = snoozeWorkstreamItem(db, { workstream: ws, itemId, until });
      console.log(JSON.stringify(res, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (flags.json) {
    try {
      const data = loadTriageData(db, { workstream });
      console.log(JSON.stringify(data, null, 2));
    } finally {
      db.close();
    }
    return;
  }

  if (flags.list || sub === "list" || !process.stdout.isTTY || !process.stdin.isTTY) {
    try {
      const data = loadTriageData(db, { workstream });
      console.log(formatPlainTriage(data));
    } finally {
      db.close();
    }
    return;
  }

  // Interactive TUI owns db.close() on exit
  runInteractiveTriage(db, { workstream });
}

export async function runOrch(argv) {
  const flags = parseFlags(argv);
  const [sub = "check"] = flags._;
  const db = await openDatabase(resolveDbPath());

  try {
    if (sub === "check") {
      const res = runOrchCheck(db, {
        dryRun: Boolean(flags["dry-run"]),
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (res.should_wake && res.wake_text) {
        console.log(res.wake_text);
      } else {
        const lanesTodayLabel =
          res.lanes_per_day_limit == null
            ? `${res.lanes_today} lanes today`
            : `${res.lanes_today}/${res.lanes_per_day_limit} lanes today`;
        console.log(`[orchestrator] Quiet (${res.workstreams.length} workstreams, ${lanesTodayLabel}).`);
      }
      return;
    }

    if (sub === "record") {
      const kind = typeof flags.kind === "string" ? flags.kind : "";
      const workstream =
        typeof flags.workstream === "string"
          ? flags.workstream
          : typeof flags.ws === "string"
            ? flags.ws
            : "";
      const text = typeof flags.text === "string" ? flags.text : "";
      const ids =
        typeof flags.ids === "string"
          ? flags.ids
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      // A bare name nobody uses yet takes this folder's project, as on the MCP path.
      let wsKey = workstream;
      try {
        const cwd = process.cwd();
        wsKey =
          resolveWorkstreamKey(db, workstream, { project: projectOf(cwd, detectGitContext(cwd).gitCommonDir) }) ||
          workstream;
      } catch {
        // recordOrchAction reports the ambiguity
      }
      const res = recordOrchAction(db, { kind, workstream: wsKey, text, ids });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.message);
      }
      if (res.is_error) process.exit(1);
      return;
    }

    if (sub === "digest") {
      const res = renderOrchDigest(db, {
        markLooked: Boolean(flags["mark-looked"]),
        digestPath: typeof flags.out === "string" ? flags.out : undefined,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.digest.trimEnd());
      }
      return;
    }

    console.error(`Unknown orch subcommand: ${sub}. Expected: check, record, digest.`);
    process.exit(2);
  } finally {
    db.close();
  }
}

export async function runAgyRemoteControl(argv) {
  const flags = parseFlags(argv);
  const { enableWhenPromptShows } = await import("./agy-remote-control.mjs");
  const res = await enableWhenPromptShows({
    pane: typeof flags.pane === "string" ? flags.pane : process.env.TMUX_PANE,
    waitFor: typeof flags["wait-for"] === "string" ? flags["wait-for"] : process.env.X_HARNESS_AGY_RC_WAIT_FOR || "",
    timeoutMs: flags.timeout ? Number(flags.timeout) * 1000 : undefined,
  });
  if (!res.ok) {
    console.error(`agy-remote-control: ${res.reason}`);
    process.exit(1);
  }
}

export async function runLaunch(argv) {
  const flags = parseFlags(argv);
  const [nameArg] = flags._;
  const dryRun = Boolean(flags["dry-run"] || flags["print-cmd"]);
  let launchCwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  if (typeof flags.worktree === "string" && flags.worktree.trim()) {
    const wt = ensureWorktree({
      name: flags.worktree.trim(),
      cwd: launchCwd,
      base: typeof flags.base === "string" ? flags.base : "main",
      dryRun,
    });
    if (!wt.ok) {
      console.error(wt.error || `Failed to prepare worktree "${flags.worktree}".`);
      process.exit(1);
    }
    launchCwd = wt.worktreeDir;
    if (!flags.json && !flags["print-cmd"]) {
      console.log(`[worktree] ${wt.reused ? "reused" : wt.dry_run ? "would create" : "created"} ${wt.worktreeDir} (${wt.branch})`);
    }
  }
  const plan = buildLaunchPlan({
    name: typeof flags.name === "string" ? flags.name : nameArg,
    harness: typeof flags.harness === "string" ? flags.harness : "claude",
    role: typeof flags.role === "string" ? flags.role : undefined,
    permissionMode:
      typeof flags["permission-mode"] === "string" ? flags["permission-mode"] : undefined,
    workstream:
      typeof flags.workstream === "string"
        ? flags.workstream
        : typeof flags.ws === "string"
          ? flags.ws
          : undefined,
    cwd: launchCwd,
    prompt: typeof flags.prompt === "string" ? flags.prompt : undefined,
    model: typeof flags.model === "string" ? flags.model : undefined,
    effort: typeof flags.effort === "string" ? flags.effort : undefined,
    mode: typeof flags.mode === "string" ? flags.mode : undefined,
    tmuxSession: flags["no-tmux"]
      ? null
      : typeof flags["tmux-session"] === "string"
        ? flags["tmux-session"]
        : undefined,
  });

  // A builder joins its workstream's tab by the tab's title, which holds only the bare
  // name. When another project has a workstream of that name, it gets its own tab instead.
  if (!dryRun && plan.role === "builder" && plan.workstream && plan.tmux_session) {
    try {
      const db = await openDatabase(resolveDbPath());
      try {
        plan.tmux_shared_name = bareNameShared(db, plan.workstream);
      } finally {
        db.close();
      }
    } catch {
      // Can't tell whose tab is whose without the database: don't join one.
      plan.tmux_shared_name = true;
    }
  }

  const result = executeLaunch(plan, {
    dryRun,
    useTmux: flags["no-tmux"] ? false : Boolean(plan.tmux_session),
  });

  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (flags["print-cmd"]) {
    console.log(`cd ${shellQuote(plan.cwd)} && ${plan.shell_command}`);
  } else if (result.dry_run) {
    console.log(`Window:  ${plan.window_title}`);
    console.log(`CWD:     ${plan.cwd}`);
    console.log(`Command: ${plan.shell_command}`);
    if (plan.tmux_args) {
      console.log(`tmux:    tmux ${plan.tmux_args.join(" ")}`);
    }
  } else if (!result.ok) {
    console.error(result.error || `Launch failed (exit ${result.exit_code ?? 1}).`);
    process.exit(1);
  } else if (result.mode === "tmux") {
    const where =
      result.placed === "pane"
        ? "as a pane in its workstream's tab"
        : result.tab_title && result.tab_title !== plan.window_title
          ? `in tab "${result.tab_title}"`
          : "in a new tab";
    console.log(`[launched] ${plan.window_title} in tmux session "${plan.tmux_session}", ${where}`);
  }
}

export async function runPrWatch(argv) {
  const flags = parseFlags(argv);
  const workstream =
    typeof flags.workstream === "string"
      ? flags.workstream
      : typeof flags.ws === "string"
        ? flags.ws
        : undefined;
  const prUrl = typeof flags.pr === "string" ? flags.pr : undefined;
  const targetAgent = typeof flags.agent === "string" ? flags.agent : undefined;
  const dryRun = Boolean(flags["dry-run"]);
  const intervalSec = flags.interval ? Math.max(15, Number(flags.interval) || 120) : 0;

  const db = await openDatabase(resolveDbPath());
  // A bare name nobody uses yet takes this folder's project, as on the MCP path.
  const cwdNow = process.cwd();
  const wsKey = workstream
    ? requireWorkstreamKey(db, workstream, { project: projectOf(cwdNow, detectGitContext(cwdNow).gitCommonDir) })
    : undefined;
  try {
    do {
      const res = pollTrackedPrs(db, { workstream: wsKey, prUrl, targetAgent, dryRun });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(`[pr-watch] checked ${res.checked} PR(s), ${res.events_count} new event(s)`);
        for (const r of res.results) {
          if (r.error) {
            console.error(`  ! ${r.pr_url}: ${r.error}`);
            continue;
          }
          for (const e of r.events) {
            console.log(`  - [${e.kind}] ${e.summary}${r.routed_to?.length ? ` -> ${r.routed_to.join(", ")}` : ""}`);
          }
        }
      }
      if (!intervalSec || flags.once) break;
      await sleep(intervalSec * 1000);
    } while (true);
  } finally {
    db.close();
  }
}

export async function runCall(argv) {
  const flags = parseFlags(argv);
  const [toolName, rawJson] = flags._;

  if (flags.list || toolName === "--list") {
    const list = ALL_TOOLS.map((t) => ({ name: t.name, description: t.description }));
    if (flags.json) {
      console.log(JSON.stringify({ count: list.length, tools: list }, null, 2));
    } else {
      for (const t of list) {
        console.log(`${t.name}  —  ${t.description}`);
      }
    }
    return;
  }

  if (!toolName) {
    console.error(
      "Usage: x-harness call <tool_name> ['<json_args>'] [--name <handle>] [--harness <h>] [--role <r>] [--permission-mode <m>]\n       x-harness call --list [--json]"
    );
    process.exit(2);
  }

  let jsonText = rawJson;
  if ((!jsonText || jsonText === "-") && !process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const stdinStr = Buffer.concat(chunks).toString("utf8").trim();
    if (stdinStr) jsonText = stdinStr;
  }

  let parsedArgs = {};
  if (jsonText && jsonText !== "-") {
    try {
      parsedArgs = JSON.parse(jsonText);
    } catch (err) {
      console.error(`Invalid JSON arguments: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(2);
    }
    if (!parsedArgs || typeof parsedArgs !== "object" || Array.isArray(parsedArgs)) {
      console.error("Tool arguments must be a JSON object.");
      process.exit(2);
    }
  }

  const db = await openDatabase(resolveDbPath());
  try {
    const handle = typeof flags.name === "string" ? flags.name : undefined;
    const harness =
      typeof flags.harness === "string"
        ? flags.harness
        : process.env.X_HARNESS_HARNESS || "cli";
    const role = typeof flags.role === "string" ? flags.role : undefined;
    if (flags.mode !== undefined) {
      console.error(
        "[x-harness] Warning: --mode is a launch-only flag and is ignored by `x-harness call`. Use --permission-mode for session ceiling or pass mode inside the JSON args."
      );
    }
    const cliPermissionMode =
      typeof flags["permission-mode"] === "string" ? flags["permission-mode"] : undefined;
    const cwd = typeof flags.cwd === "string" ? resolve(flags.cwd) : process.cwd();

    if (toolName === "inbox_delegate" && String(parsedArgs.mode || "async").toLowerCase() !== "wait") {
      throw new Error(
        'One-shot `x-harness call inbox_delegate` closes the database on exit and cannot deliver async results. Pass `"mode": "wait"` (or invoke inbox_delegate via MCP).'
      );
    }

    const session = createInboxSession(db, {
      harness,
      cwd,
      role,
      name: handle,
      oneShotPermissionMode: cliPermissionMode,
      autoRegister: false,
      oneShot: true,
    });
    if (handle || role || cliPermissionMode) {
      session.registerSelf(session.name, undefined, {
        role,
        permissionMode: cliPermissionMode,
      });
    }

    const dispatch = createToolDispatcher(db, session, {
      delegateOpts: { killOnTimeout: true },
    });
    const result = await dispatch(toolName, parsedArgs);
    console.log(JSON.stringify(result, null, 2));
    if (toolName === "inbox_delegate" && result?.timed_out) {
      process.exit(1);
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  } finally {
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
      if (r.kind === "kept") {
        console.log(`[kept] skill folder with files x-harness didn't write (${r.dest})`);
      } else {
        console.log(`[removed] skill ${r.kind} (${r.dest})`);
      }
    }
    const skillBackups = join(homedir(), ".agents", "skill-backups");
    if (existsSync(skillBackups)) {
      console.log(`[note] skill folders init moved aside are kept in ${skillBackups}; move back any you want.`);
    }
  }
  const removedShim = uninstallCliShim();
  if (removedShim) {
    console.log(`[removed] cli symlink (${removedShim.dest})`);
  }
  for (const r of uninstallVsCodeWakeExtension()) {
    console.log(`[removed] ${r.editor} wake extension (${r.dest})`);
  }
  if (flags.purge) {
    const dbPath = resolveDbPath();
    for (const suffix of ["", "-wal", "-shm"]) {
      rmSync(dbPath + suffix, { force: true });
    }
    console.log(`[purged] ${dbPath}`);
    const { removeSearchIndex, resolveSearchDbPath } = await import("./search.mjs");
    const searchPath = resolveSearchDbPath();
    if (existsSync(searchPath)) {
      removeSearchIndex(searchPath);
      console.log(`[purged] ${searchPath}`);
    }
  }
}
