import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { basename } from "node:path";

const MAX_HANDLE_LEN = 40;
const DEFAULT_READ_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_OFFLINE_AGENT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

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
  try {
    const res = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 1500,
    });
    if (res.status === 0) {
      const branch = res.stdout.trim();
      return branch || null;
    }
  } catch {
    // Not a git repo or git unavailable
  }
  return null;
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
  const harness = opts.harness || process.env.AGENT_INBOX_HARNESS || "unknown";
  const cwd = opts.cwd || process.cwd();
  const pid = opts.pid ?? process.pid;
  const sessionId = opts.sessionId || randomBytes(6).toString("hex");
  const branch = opts.branch !== undefined ? opts.branch : detectGitBranch(cwd);

  const harnessSlug = sanitizeSegment(harness, 10) || "agent";
  const defaultSlug = cleanBranchOrDirSlug(branch, cwd);
  // Reserve 4 chars so collision suffixes like `-2`, `-99` are never truncated off
  const baseDefault = sanitizeSegment(`${harnessSlug}-${defaultSlug}`, MAX_HANDLE_LEN - 4) || "session";

  let myName = baseDefault;
  let mySummary = null;

  function registerSelf(name, summary) {
    const clean = sanitizeSegment(name, MAX_HANDLE_LEN);
    if (!clean || clean === "*") {
      throw new Error("Invalid agent name. Use letters, digits, '.', '_', or '-' (not '*').");
    }
    const now = Date.now();
    const prevName = myName;

    db.transaction(() => {
      const existing = db.get("SELECT id, pid, name FROM agents WHERE name = ?", clean);
      if (existing && existing.id !== sessionId) {
        if (isPidAlive(existing.pid)) {
          throw new Error(
            `Handle "${clean}" is already held by an active session (pid ${existing.pid}). Pick another name.`
          );
        }
        db.run("DELETE FROM agents WHERE id = ?", existing.id);
      }

      db.run("DELETE FROM agents WHERE id = ?", sessionId);
      db.run(
        `INSERT INTO agents (id, name, harness, cwd, branch, pid, summary, registered_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sessionId,
        clean,
        harness,
        cwd,
        branch,
        pid,
        summary !== undefined ? summary : mySummary,
        now,
        now
      );
    });

    myName = clean;
    if (summary !== undefined) mySummary = summary;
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

    // Prune old direct read messages & old broadcasts
    db.run("DELETE FROM messages WHERE read_at IS NOT NULL AND read_at < ?", readCutoff);
    db.run(
      "DELETE FROM broadcast_reads WHERE message_id NOT IN (SELECT id FROM messages)"
    );

    // Prune dead agent rows older than 24h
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
      db.get(
        "SELECT COUNT(*) AS c FROM messages WHERE to_name = ? AND read_at IS NULL",
        agentName
      )?.c ?? 0;

    const broadcasts =
      db.get(
        `SELECT COUNT(*) AS c FROM messages m
         WHERE m.to_name = '*'
           AND m.from_name != ?
           AND NOT EXISTS (
             SELECT 1 FROM broadcast_reads br
             WHERE br.message_id = m.id AND br.agent_name = ?
           )`,
        agentName,
        agentName
      )?.c ?? 0;

    return Number(direct) + Number(broadcasts);
  }

  function fetchMessages({
    forName = myName,
    includeRead = false,
    threadId,
    from,
    limit = 50,
    markRead = true,
  } = {}) {
    const capped = Math.max(1, Math.min(Number(limit) || 50, 200));
    const clauses = [`(m.to_name = ? OR (m.to_name = '*' AND m.from_name != ?))`];
    const params = [forName, forName];

    if (!includeRead) {
      clauses.push(
        `((m.to_name = ? AND m.read_at IS NULL) OR (m.to_name = '*' AND NOT EXISTS (
            SELECT 1 FROM broadcast_reads br WHERE br.message_id = m.id AND br.agent_name = ?
         )))`
      );
      params.push(forName, forName);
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
              m.subject, m.body, m.priority, m.created_at, m.read_at
       FROM messages m
       WHERE ${clauses.join(" AND ")}
       ORDER BY m.id ASC
       LIMIT ?`,
      ...params
    );

    if (markRead && rows.length > 0) {
      const now = Date.now();
      db.transaction(() => {
        for (const r of rows) {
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
  }

  async function sendMessage({
    to,
    body,
    subject,
    threadId,
    priority = "normal",
    waitForReplySeconds,
  }) {
    const cleanTo = to === "*" ? "*" : sanitizeSegment(to, MAX_HANDLE_LEN);
    if (!cleanTo) throw new Error("Recipient 'to' is required (agent handle or '*').");
    if (!body || !String(body).trim()) throw new Error("Message 'body' cannot be empty.");

    const cleanPriority = ["low", "normal", "urgent"].includes(priority) ? priority : "normal";
    const now = Date.now();
    const resolvedThreadId = threadId?.trim() || `thread-${randomBytes(4).toString("hex")}`;

    const info = db.run(
      `INSERT INTO messages (thread_id, from_name, from_harness, to_name, subject, body, priority, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      resolvedThreadId,
      myName,
      harness,
      cleanTo,
      subject ?? null,
      String(body),
      cleanPriority,
      now
    );

    const recipientRow =
      cleanTo === "*"
        ? null
        : db.get("SELECT name, harness, pid FROM agents WHERE name = ?", cleanTo);

    const result = {
      message_id: info.lastInsertRowid,
      thread_id: resolvedThreadId,
      from: myName,
      to: cleanTo,
      priority: cleanPriority,
      recipient_status:
        cleanTo === "*"
          ? "broadcast"
          : recipientRow
            ? isPidAlive(recipientRow.pid)
              ? `online (${recipientRow.harness})`
              : `offline (${recipientRow.harness}, queued)`
            : "not_registered_yet (queued)",
    };

    if (waitForReplySeconds && Number(waitForReplySeconds) > 0) {
      const reply = await waitForMessages({
        timeoutSeconds: Number(waitForReplySeconds),
        threadId: resolvedThreadId,
      });
      result.reply = reply;
    }

    return result;
  }

  function listAgents(includeOffline = false) {
    const rows = db.all("SELECT * FROM agents ORDER BY last_seen_at DESC");
    return rows
      .map((r) => ({
        name: r.name,
        is_self: r.id === sessionId,
        online: isPidAlive(r.pid),
        pid: r.pid,
        harness: r.harness,
        branch: r.branch,
        cwd: r.cwd,
        summary: r.summary,
        unread_count: countUnread(r.name),
        last_seen_iso: new Date(r.last_seen_at).toISOString(),
      }))
      .filter((a) => includeOffline || a.online);
  }

  function whoami() {
    return {
      name: myName,
      harness,
      cwd,
      branch,
      summary: mySummary,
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
    whoami,
    registerSelf,
    touchSelf,
    countUnread,
    fetchMessages,
    waitForMessages,
    sendMessage,
    listAgents,
    pruneStale,
  };
}
