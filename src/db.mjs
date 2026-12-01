/**
 * Dual-runtime SQLite adapter: uses `bun:sqlite` under Bun and `node:sqlite`
 * (DatabaseSync) under Node >= 22.5 — zero external or native dependencies.
 */

import { chmodSync, mkdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";

export function resolveDataDir() {
  if (process.env.AGENT_INBOX_DIR) return process.env.AGENT_INBOX_DIR;
  if (platform() === "win32") {
    return join(process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "agent-inbox");
  }
  const xdg = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(xdg, "agent-inbox");
}

export function resolveDbPath() {
  return process.env.AGENT_INBOX_DB || join(resolveDataDir(), "inbox.db");
}

const SCHEMA_SQL = `
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    harness TEXT NOT NULL,
    cwd TEXT NOT NULL,
    branch TEXT,
    pid INTEGER NOT NULL,
    summary TEXT,
    registered_at INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    thread_id TEXT NOT NULL,
    from_name TEXT NOT NULL,
    from_harness TEXT NOT NULL,
    to_name TEXT NOT NULL,
    subject TEXT,
    body TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal',
    created_at INTEGER NOT NULL,
    read_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_messages_to_unread
    ON messages (to_name, read_at, id);

  CREATE INDEX IF NOT EXISTS idx_messages_thread
    ON messages (thread_id, id);

  CREATE TABLE IF NOT EXISTS broadcast_reads (
    message_id INTEGER NOT NULL,
    agent_name TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, agent_name)
  );
`;

export async function openDatabase(dbPath = resolveDbPath()) {
  mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });

  let raw;
  let isBun = typeof globalThis.Bun !== "undefined";

  if (isBun) {
    const { Database } = await import("bun:sqlite");
    raw = new Database(dbPath, { create: true });
  } else {
    // Suppress experimental SQLite warning in Node 22 when writing to stdio MCP
    const { DatabaseSync } = await import("node:sqlite");
    raw = new DatabaseSync(dbPath);
  }

  try {
    chmodSync(dbPath, 0o600);
  } catch {
    // Ignore on platforms/filesystems without POSIX chmod
  }

  raw.exec("PRAGMA busy_timeout = 5000;");
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      raw.exec(SCHEMA_SQL);
      break;
    } catch (err) {
      const msg = String(err?.message || err);
      if (attempt < 4 && (msg.includes("locked") || msg.includes("BUSY"))) {
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }

  return {
    path: dbPath,
    exec(sql) {
      raw.exec(sql);
    },
    get(sql, ...params) {
      return raw.prepare(sql).get(...params) ?? null;
    },
    all(sql, ...params) {
      return raw.prepare(sql).all(...params);
    },
    run(sql, ...params) {
      const info = raw.prepare(sql).run(...params);
      return {
        changes: Number(info?.changes ?? 0),
        lastInsertRowid: Number(info?.lastInsertRowid ?? 0),
      };
    },
    transaction(fn) {
      raw.exec("BEGIN IMMEDIATE");
      try {
        const res = fn();
        raw.exec("COMMIT");
        return res;
      } catch (err) {
        try {
          raw.exec("ROLLBACK");
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    },
    close() {
      raw.close();
    },
  };
}
