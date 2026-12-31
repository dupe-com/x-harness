/**
 * Dual-runtime SQLite adapter: uses `bun:sqlite` under Bun and `node:sqlite`
 * (DatabaseSync) under Node >= 22.5 — zero external or native dependencies.
 */

import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir, platform } from "node:os";
import { dirname, join } from "node:path";

function resolveBaseDataRoot() {
  if (platform() === "win32") {
    return process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  }
  return process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
}

export function resolveDataDir() {
  if (process.env.X_HARNESS_DIR) return process.env.X_HARNESS_DIR;
  if (process.env.AGENT_INBOX_DIR) return process.env.AGENT_INBOX_DIR;
  return join(resolveBaseDataRoot(), "x-harness");
}

export function resolveDbPath() {
  if (process.env.X_HARNESS_DB) return process.env.X_HARNESS_DB;
  if (process.env.AGENT_INBOX_DB) return process.env.AGENT_INBOX_DB;
  const primary = join(resolveDataDir(), "state.db");
  const legacy = join(resolveBaseDataRoot(), "agent-inbox", "inbox.db");
  // Preserve seamless zero-downtime sharing with already-running legacy agent-inbox sessions.
  if (!existsSync(primary) && existsSync(legacy)) return legacy;
  return primary;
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
    role TEXT NOT NULL DEFAULT 'solo',
    workstream TEXT,
    worktree_root TEXT,
    state TEXT NOT NULL DEFAULT 'idle',
    state_note TEXT,
    pr_url TEXT,
    tmux_target TEXT,
    terminal_target TEXT,
    watcher_pid INTEGER,
    last_nudged_at INTEGER,
    permission_mode TEXT,
    live_permission_mode TEXT,
    attention TEXT,
    attention_at INTEGER,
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
    deliver_mode TEXT,
    idempotency_key TEXT,
    request_id TEXT,
    created_at INTEGER NOT NULL,
    read_at INTEGER,
    surfaced_at INTEGER,
    resolved_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_messages_to_unread
    ON messages (to_name, read_at, id);

  CREATE INDEX IF NOT EXISTS idx_messages_thread
    ON messages (thread_id, id);

  CREATE TABLE IF NOT EXISTS delegations (
    id TEXT PRIMARY KEY,
    parent_name TEXT NOT NULL,
    parent_harness TEXT NOT NULL,
    thread_id TEXT,
    idempotency_key TEXT,
    target_harness TEXT NOT NULL,
    requested_model TEXT,
    executed_model TEXT,
    permission_mode TEXT NOT NULL DEFAULT 'ask',
    isolation TEXT NOT NULL DEFAULT 'shared',
    cwd TEXT NOT NULL,
    worktree_dir TEXT,
    branch TEXT,
    task TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'running',
    exit_code INTEGER,
    result_text TEXT,
    error_text TEXT,
    pid INTEGER,
    started_at INTEGER NOT NULL,
    completed_at INTEGER,
    delivered_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_delegations_parent
    ON delegations (parent_name, started_at DESC);

  CREATE TABLE IF NOT EXISTS broadcast_reads (
    message_id INTEGER NOT NULL,
    agent_name TEXT NOT NULL,
    read_at INTEGER NOT NULL,
    PRIMARY KEY (message_id, agent_name)
  );

  CREATE TABLE IF NOT EXISTS workstreams (
    name TEXT PRIMARY KEY,
    repo_root TEXT NOT NULL,
    pattern TEXT NOT NULL,
    emoji TEXT,
    owner_agent TEXT,
    board_path TEXT,
    status_path TEXT,
    members_json TEXT NOT NULL DEFAULT '[]',
    dropped_json TEXT NOT NULL DEFAULT '[]',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS board_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workstream TEXT NOT NULL,
    actor TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_board_events_ws
    ON board_events (workstream, id);

  CREATE TABLE IF NOT EXISTS workstream_items (
    workstream TEXT NOT NULL,
    id TEXT NOT NULL,
    section TEXT NOT NULL,
    text TEXT NOT NULL,
    since_at INTEGER NOT NULL,
    progress_at INTEGER,
    pushed_at INTEGER,
    snoozed_until INTEGER,
    updated_by TEXT,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workstream, section, id)
  );

  CREATE INDEX IF NOT EXISTS idx_workstream_items_ws
    ON workstream_items (workstream, section, since_at);

  CREATE TABLE IF NOT EXISTS human_answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    workstream TEXT NOT NULL,
    item_id TEXT NOT NULL,
    item_text_snapshot TEXT NOT NULL,
    answer TEXT NOT NULL,
    reply_text TEXT,
    created_at INTEGER NOT NULL,
    handled_at INTEGER
  );

  CREATE INDEX IF NOT EXISTS idx_human_answers_ws_item
    ON human_answers (workstream, item_id, id);

  CREATE TABLE IF NOT EXISTS orch_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    day_key TEXT NOT NULL,
    kind TEXT NOT NULL,
    workstream TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_orch_actions_day
    ON orch_actions (day_key, kind);

  CREATE INDEX IF NOT EXISTS idx_orch_actions_ws
    ON orch_actions (workstream, created_at);

  CREATE TABLE IF NOT EXISTS orch_offers (
    offer_key TEXT PRIMARY KEY,
    workstream TEXT NOT NULL,
    kind TEXT NOT NULL,
    tries INTEGER NOT NULL DEFAULT 1,
    first_offered_at INTEGER NOT NULL,
    last_offered_at INTEGER NOT NULL,
    resolved_at INTEGER
  );

  CREATE TABLE IF NOT EXISTS orch_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pr_watch_state (
    pr_url TEXT PRIMARY KEY,
    agent_name TEXT,
    workstream TEXT,
    snapshot_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );
`;

const AGENT_MIGRATIONS = [
  ["role", "TEXT NOT NULL DEFAULT 'solo'"],
  ["workstream", "TEXT"],
  ["worktree_root", "TEXT"],
  ["state", "TEXT NOT NULL DEFAULT 'idle'"],
  ["state_note", "TEXT"],
  ["pr_url", "TEXT"],
  ["tmux_target", "TEXT"],
  ["terminal_target", "TEXT"],
  ["watcher_pid", "INTEGER"],
  ["last_nudged_at", "INTEGER"],
  ["permission_mode", "TEXT"],
  ["live_permission_mode", "TEXT"],
  ["attention", "TEXT"],
  ["attention_at", "INTEGER"],
];

const MESSAGE_MIGRATIONS = [
  ["surfaced_at", "INTEGER"],
  ["deliver_mode", "TEXT"],
  ["idempotency_key", "TEXT"],
  ["request_id", "TEXT"],
  ["resolved_at", "INTEGER"],
];

const SCHEMA_VERSION = AGENT_MIGRATIONS.length * 100 + MESSAGE_MIGRATIONS.length;

function applyAdditiveMigrations(raw) {
  const versionRow = raw.prepare("PRAGMA user_version").get();
  const currentVersion = Number(versionRow?.user_version ?? 0);
  if (currentVersion >= SCHEMA_VERSION) return;

  const addColumnSafe = (table, col, def) => {
    try {
      raw.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def};`);
    } catch (err) {
      if (!String(err?.message || err).toLowerCase().includes("duplicate column")) {
        throw err;
      }
    }
  };
  const agentCols = new Set(raw.prepare("PRAGMA table_info(agents)").all().map((c) => c.name));
  for (const [col, def] of AGENT_MIGRATIONS) {
    if (!agentCols.has(col)) addColumnSafe("agents", col, def);
  }
  const msgCols = new Set(raw.prepare("PRAGMA table_info(messages)").all().map((c) => c.name));
  for (const [col, def] of MESSAGE_MIGRATIONS) {
    if (!msgCols.has(col)) addColumnSafe("messages", col, def);
  }
  raw.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_idempotency
      ON messages (from_name, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_messages_request_id
      ON messages (request_id, read_at)
      WHERE request_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_delegations_idempotency
      ON delegations (parent_name, idempotency_key)
      WHERE idempotency_key IS NOT NULL;
    PRAGMA user_version = ${SCHEMA_VERSION};
  `);
}

/** Opens any SQLite file under Node or Bun, with no schema applied. */
async function openRaw(dbPath, { readOnly = false } = {}) {
  if (typeof globalThis.Bun !== "undefined") {
    const { Database } = await import("bun:sqlite");
    return new Database(dbPath, readOnly ? { readonly: true } : { create: true });
  }
  const { DatabaseSync } = await import("node:sqlite");
  return readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
}

export async function openSqliteFile(dbPath, options) {
  return wrapDatabase(await openRaw(dbPath, options), dbPath);
}

/**
 * Opens the state database. `readOnly` is for inventory commands: it returns null when the file
 * does not exist, and otherwise opens it without creating a folder, a table or a column.
 */
export async function openDatabase(dbPath = resolveDbPath(), { readOnly = false } = {}) {
  if (readOnly && !existsSync(dbPath)) return null;
  if (!readOnly) mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });

  const raw = await openRaw(dbPath, { readOnly });

  if (readOnly) {
    // query_only also covers a Node too old to know the readOnly option.
    raw.exec("PRAGMA busy_timeout = 5000; PRAGMA query_only = ON;");
    return wrapDatabase(raw, dbPath);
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
      applyAdditiveMigrations(raw);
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

  return wrapDatabase(raw, dbPath);
}

function wrapDatabase(raw, dbPath) {
  return {
    path: dbPath,
    exec(sql) {
      raw.exec(sql);
    },
    /** A reusable statement, for loops where preparing each time would dominate. */
    prepare(sql) {
      return raw.prepare(sql);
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
