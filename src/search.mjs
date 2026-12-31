/**
 * `x-harness search`: full-text search over past Claude Code, Codex and Antigravity sessions.
 *
 * The index is its own SQLite file, separate from the live message database. It holds only what
 * the user typed and what the agent replied, with secrets removed. Each search first reads what
 * was appended to the logs since the last one, so there is no daemon. Nothing leaves this machine.
 */

import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agyMessage, claudeMessage, codexMessage, isCodexSubagent } from "../skills/confused/scripts/transcripts.mjs";
import { resolveConfigPath } from "./context-tiers.mjs";
import { openSqliteFile, resolveDataDir } from "./db.mjs";
import { shellQuote } from "./launcher.mjs";
import { REDACT_VERSION, redactSecrets } from "./redact.mjs";
import { SITREP_PROMPT_LEAD } from "./sitrep.mjs";

/** Version of the `--json` output. Adding fields is fine; bump it when one is renamed or removed. */
export const SEARCH_JSON_VERSION = 1;
export const SEARCH_HARNESSES = ["claude", "codex", "agy"];

// Bump when the schema or the choice of what to index changes. A mismatch rebuilds the index.
const INDEX_VERSION = 1 * 1000 + REDACT_VERSION;
const READ_CHUNK = 4 * 1024 * 1024;
const TAIL_BYTES = 1024;
const MAX_TEXT = 100_000;
// Marks the file as a search index ("xhsi"), so a wrong X_HARNESS_SEARCH_DB cannot wipe another database.
const APPLICATION_ID = 0x78687369;
const INDEX_NAME = "search-index.db";
// files.skipped
const NOT_A_SESSION = 1;
const EXCLUDED = 2;
const FOLDER_UNKNOWN = 3; // only while an exclusion list is set

export function resolveSearchDbPath() {
  return process.env.X_HARNESS_SEARCH_DB || join(resolveDataDir(), INDEX_NAME);
}

export function removeSearchIndex(path = resolveSearchDbPath()) {
  for (const suffix of ["", "-wal", "-shm"]) rmSync(path + suffix, { force: true });
}

/**
 * Folders whose sessions are never indexed: `{ "search": { "exclude": ["name", "/a/path"] } }` in
 * the x-harness config file, plus X_HARNESS_SEARCH_EXCLUDE (comma-separated).
 */
export function searchExclusions({ env = process.env, home = homedir() } = {}) {
  const path = resolveConfigPath({ env, home });
  let listed = [];
  if (existsSync(path)) {
    try {
      listed = JSON.parse(readFileSync(path, "utf8"))?.search?.exclude ?? [];
    } catch {
      // Going on without the list would index what the user asked to leave out.
      throw new Error(`cannot read the search.exclude list: ${path} is not valid JSON`);
    }
    if (!Array.isArray(listed) || listed.some((x) => typeof x !== "string")) {
      throw new Error(`search.exclude in ${path} must be a list of folder names or paths`);
    }
  }
  const all = [...listed, ...(env.X_HARNESS_SEARCH_EXCLUDE ?? "").split(",")].map((x) => x.trim()).filter(Boolean);
  return [...new Set(all.map((x) => x.replace(/^~(?=\/|$)/, home).replace(/(.)\/+$/, "$1")))].sort();
}

/** A name matches a whole folder name anywhere in the path; a path matches itself and what is in it. */
export function isExcludedFolder(folder, exclusions) {
  if (!folder) return false;
  const lower = folder.toLowerCase();
  return exclusions.some((x) => {
    const want = x.toLowerCase();
    return want.includes("/") ? lower === want || lower.startsWith(`${want}/`) : lower.split(/[\\/]/).includes(want);
  });
}

// ---------------------------------------------------------------------------------------------
// Index file

const DROP_SQL = `
  DROP TABLE IF EXISTS messages_fts;
  DROP TABLE IF EXISTS messages;
  DROP TABLE IF EXISTS files;
  DROP TABLE IF EXISTS meta;
`;

const SCHEMA_SQL = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE files (
    id INTEGER PRIMARY KEY,
    path TEXT UNIQUE NOT NULL,
    harness TEXT NOT NULL,
    session_id TEXT NOT NULL,
    config_dir TEXT,
    cwd TEXT,
    skipped INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL,
    mtime INTEGER NOT NULL,
    inode INTEGER NOT NULL,
    offset INTEGER NOT NULL,
    tail_hash TEXT NOT NULL
  );
  CREATE INDEX idx_files_session ON files (harness, session_id);

  CREATE TABLE messages (
    id INTEGER PRIMARY KEY,
    file_id INTEGER NOT NULL,
    pos INTEGER NOT NULL,
    role TEXT NOT NULL,
    ts INTEGER NOT NULL,
    cwd TEXT,
    text TEXT NOT NULL,
    UNIQUE (file_id, pos)
  );

  CREATE VIRTUAL TABLE messages_fts USING fts5(
    text, content='messages', content_rowid='id', tokenize='porter unicode61 remove_diacritics 2'
  );
  CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text);
  END;
  CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
  END;
`;

const errText = (err) => String(err?.message || err);
const isBusy = (err) => /locked|busy/i.test(errText(err));
// Only a file with the index's own name is thrown away for being unreadable.
const isDamagedIndex = (err, path) => /malformed|not a database|corrupt/i.test(errText(err)) && basename(path) === INDEX_NAME;

function checkUsable(db, path) {
  if (!db.get("SELECT 1 AS ok FROM pragma_module_list WHERE name = 'fts5'")) {
    throw new Error("this Node or Bun was built without SQLite full-text search (FTS5); a newer Node has it");
  }
  const isIndex = () => Number(db.get("PRAGMA application_id")?.application_id ?? 0) === APPLICATION_ID;
  const isEmpty = () => db.get("SELECT count(*) AS n FROM sqlite_master").n === 0;
  // Looks twice: another search may finish setting the file up between the first two checks.
  if (!isIndex() && !isEmpty() && !isIndex()) {
    throw new Error(`${path} is another database, not a search index. Check X_HARNESS_SEARCH_DB.`);
  }
}

async function openIndexOnce(path, rebuild) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // Create it private before SQLite writes a byte; the -wal and -shm files copy this mode.
  closeSync(openSync(path, "a", 0o600));
  try {
    chmodSync(path, 0o600);
  } catch {
    // Filesystem without POSIX modes
  }
  const db = await openSqliteFile(path);
  try {
    // secure_delete zeroes freed pages, so a rebuild after a redaction fix leaves nothing behind.
    db.exec("PRAGMA busy_timeout = 15000; PRAGMA secure_delete = ON;");
    // Switching to WAL ignores busy_timeout, so another search starting now needs a retry here.
    for (let attempt = 0; ; attempt++) {
      try {
        checkUsable(db, path);
        db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        break;
      } catch (err) {
        if (attempt >= 20 || !isBusy(err)) throw err;
        await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
      }
    }
    const version = () => Number(db.get("PRAGMA user_version")?.user_version ?? 0);
    if (rebuild || version() !== INDEX_VERSION) {
      db.transaction(() => {
        // Another search may have set it up while this one waited for the lock.
        if (!rebuild && version() === INDEX_VERSION) return;
        db.exec(DROP_SQL + SCHEMA_SQL + `PRAGMA application_id = ${APPLICATION_ID}; PRAGMA user_version = ${INDEX_VERSION};`);
      });
    }
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

export async function openSearchIndex(path = resolveSearchDbPath(), { rebuild = false } = {}) {
  try {
    return await openIndexOnce(path, rebuild);
  } catch (err) {
    if (!isDamagedIndex(err, path)) throw err;
    removeSearchIndex(path);
    return openIndexOnce(path, false);
  }
}

// ---------------------------------------------------------------------------------------------
// Finding the logs

const listDir = (dir) => {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};
const realOr = (path) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/** Every main-session log on this machine, each real file once, newest first. */
export function listSessionLogs({ home = homedir(), env = process.env } = {}) {
  const logs = new Map();
  const add = (harness, path, extra) => {
    if (logs.has(path)) return;
    try {
      const st = statSync(path);
      if (st.isFile()) logs.set(path, { harness, path, size: st.size, mtime: Math.trunc(st.mtimeMs), ...extra });
    } catch {
      // Deleted between the listing and the stat
    }
  };

  // Several account folders can share one projects/ through a symlink. ~/.claude goes first, so a
  // shared log gets the plain resume command.
  const main = join(home, ".claude");
  const accounts = listDir(home).map((e) => e.name).filter((n) => n.startsWith(".claude") && n !== ".claude").sort();
  const roots = [main, ...accounts.map((n) => join(home, n))];
  if (env.CLAUDE_CONFIG_DIR) roots.push(resolve(env.CLAUDE_CONFIG_DIR));
  for (const root of roots) {
    const projects = join(root, "projects");
    for (const project of listDir(projects)) {
      const dir = realOr(join(projects, project.name));
      for (const f of listDir(dir)) {
        // Only files directly in a project folder: subagent logs sit in folders below it.
        if (!f.name.endsWith(".jsonl") || f.isDirectory()) continue;
        const path = f.isSymbolicLink() ? realOr(join(dir, f.name)) : join(dir, f.name);
        add("claude", path, { sessionId: basename(f.name, ".jsonl"), configDir: root === main ? null : root });
      }
    }
  }

  const walkCodex = (dir) => {
    for (const e of listDir(dir)) {
      const path = join(dir, e.name);
      if (e.isDirectory()) walkCodex(path);
      else if (e.name.endsWith(".jsonl")) add("codex", path, { sessionId: basename(e.name, ".jsonl").slice(-36) });
    }
  };
  for (const name of ["sessions", "archived_sessions"]) walkCodex(realOr(join(home, ".codex", name)));

  const brain = realOr(join(home, ".gemini", "antigravity-cli", "brain"));
  for (const e of listDir(brain)) {
    const dir = join(brain, e.name, ".system_generated", "logs");
    // Same conversation twice: transcript.jsonl cuts long messages short, so prefer the full one.
    const full = join(dir, "transcript_full.jsonl");
    add("agy", existsSync(full) ? full : join(dir, "transcript.jsonl"), { sessionId: e.name });
  }
  return [...logs.values()].sort((a, b) => b.mtime - a.mtime);
}

/** agy logs do not name their folder; its own summary database does. Optional: null if unreadable. */
async function readAgySummaries(home) {
  const path = join(home, ".gemini", "antigravity-cli", "conversation_summaries.db");
  if (!existsSync(path)) return null;
  let db;
  try {
    db = await openSqliteFile(path, { readOnly: true });
    const out = new Map();
    const rows = db.all("SELECT conversation_id, workspace_uris, nesting_depth, parent_conversation_id FROM conversation_summaries");
    for (const r of rows) {
      let cwd = null;
      try {
        const uri = JSON.parse(r.workspace_uris)?.[0];
        if (uri) cwd = uri.startsWith("file:") ? fileURLToPath(uri) : uri;
      } catch {
        // No folder recorded
      }
      out.set(r.conversation_id, { cwd, subagent: r.nesting_depth > 0 || Boolean(r.parent_conversation_id) });
    }
    return out;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // Already closed
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Reading a log

/** Yields `{ pos, line }` (Buffers) for each complete line in [start, end), then the leftover. */
function* readLines(fd, start, end) {
  let parts = [];
  let lineStart = start;
  for (let at = start; at < end; ) {
    const buf = Buffer.allocUnsafe(Math.min(READ_CHUNK, end - at));
    const n = readSync(fd, buf, 0, buf.length, at);
    if (n <= 0) break;
    let from = 0;
    for (let nl; (nl = buf.subarray(0, n).indexOf(10, from)) >= 0; from = nl + 1) {
      const piece = buf.subarray(from, nl);
      yield { pos: lineStart, line: parts.length ? Buffer.concat([...parts, piece]) : piece, next: at + nl + 1 };
      parts = [];
      lineStart = at + nl + 1;
    }
    if (from < n) parts.push(buf.subarray(from, n));
    at += n;
  }
  if (parts.length) yield { pos: lineStart, line: Buffer.concat(parts), next: end, partial: true };
}

function tailHash(fd, offset) {
  const len = Math.min(TAIL_BYTES, offset);
  const buf = Buffer.alloc(len);
  const n = len ? readSync(fd, buf, 0, len, offset - len) : 0;
  return createHash("sha256").update(buf.subarray(0, n)).digest("hex");
}

// Most of a log is tool output. These checks skip parsing it; quotes inside a JSON string are
// escaped, so a bare "tool_result" can only be a real key or value.
const has = (line, word) => line.includes(word);
const READERS = {
  claude: {
    wanted: (l) =>
      has(l, '"queued_command"') || (has(l, '"assistant"') ? has(l, '"text"') : has(l, '"user"') && !has(l, '"tool_result"')),
    message: claudeMessage,
  },
  codex: {
    wanted: (l) => has(l, '"response_item"') && has(l, '"message"'),
    message: codexMessage,
  },
  agy: {
    wanted: (l) => (has(l, '"USER_INPUT"') || has(l, '"PLANNER_RESPONSE"')) && has(l, '"content"'),
    message: agyMessage,
  },
};

const parseLine = (line) => {
  try {
    const row = JSON.parse(line.toString("utf8"));
    return row && typeof row === "object" ? row : null;
  } catch {
    return null;
  }
};

// Escape sequences in a transcript must not reach the terminal that prints a result.
const cleanText = (text) =>
  redactSecrets(text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, " ")).slice(0, MAX_TEXT);

function readLog(log, fd, start, state) {
  const reader = READERS[log.harness];
  let untyped = start === 0;
  const out = { messages: [], offset: start, cwd: state.cwd, sessionId: state.sessionId, skipped: 0 };
  let first = start === 0;
  for (const { pos, line, next, partial } of readLines(fd, start, log.size)) {
    const isMeta = first && log.harness === "codex";
    first = false;
    if (partial) {
      // No newline yet: finished only if it is already a whole JSON object. Else wait for the rest.
      if (!parseLine(line)) break;
    }
    out.offset = next;
    if (!line.length || !(isMeta || reader.wanted(line))) continue;
    const row = parseLine(line);
    if (!row) continue;
    if (isMeta && row.type === "session_meta") {
      if (isCodexSubagent(row.payload)) return { ...out, skipped: NOT_A_SESSION };
      out.cwd = row.payload?.cwd ?? out.cwd;
      out.sessionId = row.payload?.id ?? out.sessionId;
      continue;
    }
    const cwd = typeof row.cwd === "string" ? row.cwd : null;
    out.cwd ??= cwd;
    const msg = reader.message(row);
    if (!msg) continue;
    if (msg.role === "user") {
      // Only as the opening message: anyone can paste this prompt into a real session later.
      if (untyped && msg.text.startsWith(SITREP_PROMPT_LEAD)) return { ...out, messages: [], skipped: NOT_A_SESSION };
      untyped = false;
    }
    const text = cleanText(msg.text).trim();
    if (!text) continue;
    const ts = Date.parse(msg.t);
    out.messages.push({ pos, role: msg.role, ts: Number.isFinite(ts) ? ts : log.mtime, cwd: cwd === out.cwd ? null : cwd, text });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Updating the index

function indexLog(db, sql, log, agy, exclusions) {
  const before = sql.fileByPath.get(log.path) ?? null;
  let fd;
  try {
    fd = openSync(log.path, "r");
  } catch {
    return; // Deleted or unreadable: whatever is indexed stays
  }
  try {
    const st = fstatSync(fd);
    log = { ...log, size: st.size, mtime: Math.trunc(st.mtimeMs), inode: st.ino };
    if (before && before.size === log.size && before.mtime === log.mtime) return;
    // Carry on from the stored offset only when the log grew and the bytes before it are unchanged.
    const appended = before && log.inode === before.inode && log.size > before.size && tailHash(fd, before.offset) === before.tail_hash;
    // A log set aside for want of a folder has unread messages, so it starts over.
    const grew = appended && before.skipped !== FOLDER_UNKNOWN;
    const start = grew ? before.offset : 0;
    const known = agy?.get(log.sessionId);
    const state = { cwd: known?.cwd ?? (grew ? before.cwd : null), sessionId: grew ? before.session_id : log.sessionId };
    const skip = known?.subagent ? NOT_A_SESSION : grew ? before.skipped : 0;
    const read = skip ? { ...state, messages: [], offset: log.size, skipped: skip } : readLog(log, fd, start, state);
    // Without a folder there is no telling whether it is excluded, so wait until there is one.
    if (!read.skipped && !read.cwd && exclusions.length) Object.assign(read, { messages: [], skipped: FOLDER_UNKNOWN });
    // One message from an excluded folder leaves out the whole session.
    if (!read.skipped && [read.cwd, ...read.messages.map((m) => m.cwd)].some((dir) => isExcludedFolder(dir, exclusions))) {
      Object.assign(read, { messages: [], skipped: EXCLUDED });
    }
    const hash = tailHash(fd, read.offset);

    db.transaction(() => {
      const now = sql.fileByPath.get(log.path) ?? null;
      // Another search got here first; the next run picks up anything it did not see.
      if (now?.offset !== before?.offset || now?.tail_hash !== before?.tail_hash || now?.size !== before?.size) return;
      let id = now?.id;
      const values = [log.harness, read.sessionId, log.configDir ?? null, read.cwd ?? null, Number(read.skipped), log.size, log.mtime, log.inode, read.offset, hash];
      if (now) {
        if (!grew || read.skipped) sql.deleteMessages.run(id);
        sql.updateFile.run(...values, id);
      } else {
        // A log that moved to another folder keeps its session id: drop the copy from the old path.
        for (const old of sql.sameSession.all(log.harness, read.sessionId)) {
          // agy's shortened transcript stays beside the full one; keep only the one being read.
          if (log.harness !== "agy" && existsSync(old.path)) continue;
          sql.deleteMessages.run(old.id);
          sql.deleteFile.run(old.id);
        }
        id = Number(sql.insertFile.run(log.path, ...values).lastInsertRowid);
      }
      for (const m of read.messages) sql.insertMessage.run(id, m.pos, m.role, m.ts, m.cwd, m.text);
    });
  } finally {
    closeSync(fd);
  }
}

/** When the exclusion list changes, drops what it now covers and frees what it no longer does. */
function applyExclusions(db, exclusions) {
  const value = JSON.stringify(exclusions);
  if ((db.get("SELECT value FROM meta WHERE key = 'exclusions'")?.value ?? "[]") === value) return;
  db.transaction(() => {
    // Read again below, under the new list: what was excluded, and what has no known folder.
    db.run("DELETE FROM messages WHERE file_id IN (SELECT id FROM files WHERE cwd IS NULL)");
    db.run("DELETE FROM files WHERE skipped IN (?, ?) OR (skipped = 0 AND cwd IS NULL)", EXCLUDED, FOLDER_UNKNOWN);
    const folders = db.all(
      "SELECT id AS file_id, cwd FROM files WHERE cwd IS NOT NULL UNION SELECT file_id, cwd FROM messages WHERE cwd IS NOT NULL",
    );
    for (const id of new Set(folders.filter((f) => isExcludedFolder(f.cwd, exclusions)).map((f) => f.file_id))) {
      db.run("DELETE FROM messages WHERE file_id = ?", id);
      db.run("UPDATE files SET skipped = ? WHERE id = ?", EXCLUDED, id);
    }
    // FTS5 keeps the words of deleted rows until its segments are merged.
    db.exec("INSERT INTO messages_fts (messages_fts) VALUES ('optimize')");
    db.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('exclusions', ?)", value);
  });
  db.get("PRAGMA wal_checkpoint(TRUNCATE)");
}

/** agy's database can learn a session's folder, or that it is a helper, after its log was indexed. */
async function backfillAgyFolders(db, { home, logs, exclusions }) {
  if (!logs.some((l) => l.harness === "agy")) return null;
  const agy = await readAgySummaries(home);
  const waiting = db.all("SELECT id, session_id, skipped FROM files WHERE harness = 'agy' AND cwd IS NULL AND skipped IN (0, ?)", FOLDER_UNKNOWN);
  for (const f of waiting) {
    const known = agy?.get(f.session_id);
    if (!known || (!known.cwd && !known.subagent)) continue;
    db.transaction(() => {
      if (f.skipped === FOLDER_UNKNOWN) {
        db.run("DELETE FROM files WHERE id = ?", f.id); // never read in full, so read it now
        return;
      }
      const skipped = known.subagent ? NOT_A_SESSION : isExcludedFolder(known.cwd, exclusions) ? EXCLUDED : 0;
      if (skipped) db.run("DELETE FROM messages WHERE file_id = ?", f.id);
      db.run("UPDATE files SET cwd = ?, skipped = ? WHERE id = ?", known.cwd, skipped, f.id);
    });
  }
  return agy;
}

/**
 * Brings the index up to date, newest logs first. Each log commits on its own, so a run that is
 * stopped, or runs past `maxMs`, leaves a usable index that the next run continues.
 */
export async function updateSearchIndex(db, { home = homedir(), env = process.env, maxMs = Infinity, onProgress = () => {} } = {}) {
  const started = Date.now();
  const exclusions = searchExclusions({ env, home });
  applyExclusions(db, exclusions);
  const logs = listSessionLogs({ home, env });
  const agy = await backfillAgyFolders(db, { home, logs, exclusions });
  const known = new Map(db.all("SELECT path, size, mtime FROM files").map((r) => [r.path, r]));
  const todo = logs.filter((l) => {
    const row = known.get(l.path);
    return !row || row.size !== l.size || row.mtime !== l.mtime;
  });
  const sql = {
    fileByPath: db.prepare("SELECT * FROM files WHERE path = ?"),
    sameSession: db.prepare("SELECT id, path FROM files WHERE harness = ? AND session_id = ?"),
    insertFile: db.prepare(
      "INSERT INTO files (path, harness, session_id, config_dir, cwd, skipped, size, mtime, inode, offset, tail_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    updateFile: db.prepare(
      "UPDATE files SET harness = ?, session_id = ?, config_dir = ?, cwd = ?, skipped = ?, size = ?, mtime = ?, inode = ?, offset = ?, tail_hash = ? WHERE id = ?",
    ),
    deleteFile: db.prepare("DELETE FROM files WHERE id = ?"),
    deleteMessages: db.prepare("DELETE FROM messages WHERE file_id = ?"),
    insertMessage: db.prepare("INSERT OR IGNORE INTO messages (file_id, pos, role, ts, cwd, text) VALUES (?, ?, ?, ?, ?, ?)"),
  };
  const bytes = todo.reduce((n, l) => n + l.size, 0);
  let done = 0;
  let doneBytes = 0;
  for (const log of todo) {
    if (Date.now() - started > maxMs) break;
    indexLog(db, sql, log, agy, exclusions);
    done++;
    doneBytes += log.size;
    onProgress({ done, total: todo.length, doneBytes, bytes, elapsedMs: Date.now() - started });
  }
  return { updated: done, pending: todo.length - done, elapsedMs: Date.now() - started };
}

// ---------------------------------------------------------------------------------------------
// Searching

const STOPWORDS = new Set(
  ("a about after again all also am an and any are as at be because been before being but by can could did do does doing done " +
    "for from had has have how i if in into is it its just let me my of on or our out should so some than that the their them " +
    "then there these they this those to us was we were what when where which who why will with would you your").split(" "),
);

/** Turns a question into quoted FTS5 terms, so no character in it can act as query syntax. */
export function searchTerms(query) {
  const phrases = [];
  const rest = String(query ?? "").replace(/"([^"]*)"/g, (_, phrase) => {
    phrases.push(phrase);
    return " ";
  });
  const words = rest.match(/[\p{L}\p{N}]+(?:[-_.'’/@:][\p{L}\p{N}]+)*/gu) ?? [];
  const useful = words.filter((w) => !STOPWORDS.has(w.toLowerCase().replace(/['’].*$/, "")));
  const terms = [...phrases.filter((p) => /[\p{L}\p{N}]/u.test(p)), ...(useful.length || phrases.length ? useful : words)];
  return [...new Set(terms.map((t) => `"${t.replace(/["\0]/g, " ").trim().toLowerCase()}"`))].slice(0, 32);
}

/** A path means that folder and everything in it; a name matches as a whole word in a folder name. */
function projectFilter(db, project, home) {
  const value = project.replace(/^~(?=\/|$)/, home);
  let matches;
  if (value === "." || value === ".." || value.includes("/")) {
    const dir = resolve(value);
    matches = (folder) => folder === dir || folder.startsWith(`${dir}/`);
  } else {
    const word = new RegExp(`(?<![\\p{L}\\p{N}])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "iu");
    // The home folder is in every path, so a word in it says nothing about the project.
    matches = (folder) => word.test(folder.startsWith(`${home}/`) ? folder.slice(home.length) : folder);
  }
  const folders = db.all("SELECT cwd FROM files WHERE cwd IS NOT NULL UNION SELECT cwd FROM messages WHERE cwd IS NOT NULL");
  return {
    where: "coalesce(m.cwd, f.cwd) IN (SELECT value FROM json_each(?))",
    params: [JSON.stringify(folders.map((f) => f.cwd).filter(matches))],
  };
}

/** The session most likely asking: the log of this harness and folder written to moments ago. */
function askingSession(db, { harness, cwd }) {
  const recent = Date.now() - 10 * 60_000;
  return db.get(
    "SELECT session_id FROM files WHERE harness = ? AND cwd = ? AND skipped = 0 AND mtime > ? ORDER BY mtime DESC LIMIT 1",
    harness, cwd, recent,
  )?.session_id;
}

/** True when the shell's CLAUDE_CONFIG_DIR would send a plain `claude` to other logs than ~/.claude. */
function claudeLooksElsewhere(env, home) {
  if (!env.CLAUDE_CONFIG_DIR) return false;
  return realOr(join(resolve(env.CLAUDE_CONFIG_DIR), "projects")) !== realOr(join(home, ".claude", "projects"));
}

/** The shell command that reopens a session, or null when its log is gone and nothing can. */
export function resumeCommand({ harness, sessionId, cwd, configDir, logAvailable, folderExists, archived, elsewhere }) {
  if (!logAvailable) return null;
  const id = shellQuote(sessionId);
  const cd = cwd && folderExists ? `cd ${shellQuote(cwd)} && ` : "";
  if (harness === "codex") return `${cd}${archived ? `codex unarchive ${id} && ` : ""}codex resume ${id}`;
  if (harness === "agy") return `${cd}agy --conversation ${id}`;
  // Claude finds a session only from the folder it started in, so a removed worktree must exist again.
  const enter = cwd && !folderExists ? `mkdir -p ${shellQuote(cwd)} && cd ${shellQuote(cwd)} && ` : cd;
  const account = configDir ? `CLAUDE_CONFIG_DIR=${shellQuote(configDir)} ` : elsewhere ? "env -u CLAUDE_CONFIG_DIR " : "";
  return `${enter}${account}claude --resume ${id}`;
}

export function querySearchIndex(db, query, { project, harness, days, limit = 10, excludeSession, home = homedir(), env = process.env } = {}) {
  const terms = searchTerms(query);
  if (!terms.length) return [];
  const where = [];
  const params = [];
  if (harness) {
    where.push("f.harness = ?");
    params.push(harness);
  }
  if (days) {
    where.push("m.ts >= ?");
    params.push(Date.now() - days * 86_400_000);
  }
  if (project) {
    const p = projectFilter(db, project, home);
    where.push(p.where);
    params.push(...p.params);
  }
  if (excludeSession) {
    where.push("f.session_id <> ?");
    params.push(excludeSession);
  }
  // Ranks and counts within each session, so one long session cannot crowd out the others.
  const find = db.prepare(`
    WITH hits AS MATERIALIZED (
      SELECT rowid AS id, bm25(messages_fts) AS score FROM messages_fts WHERE messages_fts MATCH ?
    ), ranked AS (
      SELECT m.id, h.score, m.ts,
             row_number() OVER (PARTITION BY f.harness, f.session_id ORDER BY h.score, m.ts DESC) AS place,
             count(*) OVER (PARTITION BY f.harness, f.session_id) AS matches
      FROM hits h JOIN messages m ON m.id = h.id JOIN files f ON f.id = m.file_id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
    )
    SELECT m.id, m.role, m.ts, m.text, coalesce(m.cwd, f.cwd) AS folder, f.cwd AS start_folder,
           f.path, f.harness, f.session_id, f.config_dir, r.matches
    FROM ranked r JOIN messages m ON m.id = r.id JOIN files f ON f.id = m.file_id
    WHERE r.place = 1 ORDER BY r.score, r.ts DESC`);

  // Messages with every word first; then, if there is room, messages with some of them.
  const sessions = new Map();
  const texts = new Set();
  const collect = (match) => {
    for (const row of find.all(match, ...params)) {
      if (sessions.size >= limit) break;
      const key = `${row.harness}:${row.session_id}`;
      if (sessions.has(key)) continue;
      // A forked session copies earlier messages, with their times, into a new log.
      const same = `${row.ts} ${row.text}`;
      if (texts.has(same)) continue;
      texts.add(same);
      sessions.set(key, { row, match, matches: row.matches });
    }
  };
  collect(terms.join(" AND "));
  if (sessions.size < limit && terms.length > 1) collect(terms.join(" OR "));

  // node:sqlite binds numbers as REAL, and FTS5 then ignores `rowid = ?` and returns the first match.
  const elsewhere = claudeLooksElsewhere(env, home);
  const snippet = db.prepare(
    `SELECT snippet(messages_fts, 0, char(1), char(2), '…', 64) AS s FROM messages_fts
     WHERE messages_fts MATCH ? AND rowid = CAST(? AS INTEGER)`,
  );
  return [...sessions.values()].map(({ row, match, matches }) => {
    const marked = snippet.get(match, row.id)?.s ?? row.text.slice(0, 400);
    const logAvailable = existsSync(row.path);
    const folderExists = Boolean(row.start_folder) && existsSync(row.start_folder);
    return {
      harness: row.harness,
      session_id: row.session_id,
      date: new Date(row.ts).toISOString(),
      role: row.role,
      project: row.folder ? basename(row.folder) : null,
      folder: row.folder ?? null,
      start_folder: row.start_folder ?? null,
      text: marked.replace(/[\x01\x02]/g, ""),
      marked,
      matches_in_session: matches,
      matched_all_words: match === terms.join(" AND "),
      log_path: row.path,
      log_available: logAvailable,
      folder_exists: folderExists,
      resume: resumeCommand({
        harness: row.harness,
        sessionId: row.session_id,
        cwd: row.start_folder,
        configDir: row.config_dir,
        logAvailable,
        folderExists,
        archived: basename(dirname(row.path)) === "archived_sessions",
        elsewhere,
      }),
    };
  });
}

/** Update, then search. Returns the documented `--json` object, plus `marked` on each result. */
export async function searchSessions(query, options = {}) {
  const { dbPath = resolveSearchDbPath(), home, env, maxMs, onProgress, rebuild = false, askedBy, ...filters } = options;
  const attempt = async (again) => {
    const db = await openSearchIndex(dbPath, { rebuild });
    try {
      const update = await updateSearchIndex(db, { home, env, maxMs, onProgress });
      if (!filters.excludeSession && askedBy) filters.excludeSession = askingSession(db, askedBy);
      const results = query ? querySearchIndex(db, query, { ...filters, home, env }) : [];
      const counts = db.get(
        "SELECT (SELECT count(*) FROM files WHERE skipped = 0) AS sessions, (SELECT count(*) FROM messages) AS messages",
      );
      return {
        version: SEARCH_JSON_VERSION,
        query: query || null,
        filters: {
          project: filters.project ?? null,
          harness: filters.harness ?? null,
          days: filters.days ?? null,
          limit: filters.limit ?? 10,
        },
        excluded_session: filters.excludeSession ?? null,
        count: results.length,
        results,
        index: {
          path: dbPath,
          complete: update.pending === 0,
          logs_updated: update.updated,
          logs_pending: update.pending,
          update_ms: update.elapsedMs,
          sessions: counts.sessions,
          messages: counts.messages,
        },
      };
    } catch (err) {
      if (!again || !isDamagedIndex(err, dbPath)) throw err;
    } finally {
      db.close();
    }
    removeSearchIndex(dbPath);
    return attempt(false);
  };
  return attempt(true);
}

// ---------------------------------------------------------------------------------------------
// Command line

export const SEARCH_USAGE = `Usage: x-harness search '<question or words>' [options]

Finds past Claude Code, Codex and Antigravity sessions on this machine by what you typed and what
the agent replied. Shows the best match per session and the command that reopens it.

  --project <name|path>   only folders with this word in their path, or inside this path
  --harness <h>           only claude, codex or agy
  --days <n>              only messages from the last n days
  --limit <n>             how many sessions to show (default 10, at most 100)
  --json                  machine-readable output on stdout
  --max-seconds <n>       stop updating the index after n seconds and search what is there
  --rebuild               throw the index away and build it again (works without a question)

Use single quotes: inside double quotes the shell turns "$100" into something else.
Put words in "double quotes" inside the question to match them as an exact phrase.
Sessions in folders listed under search.exclude in ~/.config/x-harness/config.json are never indexed.
The index is private to you and safe to delete: x-harness search --rebuild makes a new one.`;

const VALUE_FLAGS = new Set(["project", "harness", "days", "limit", "max-seconds", "asked-by"]);
const BOOL_FLAGS = new Set(["json", "rebuild", "help"]);

export function parseSearchArgs(argv) {
  const flags = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--") {
      words.push(...argv.slice(i + 1));
      break;
    }
    if (tok === "-h") flags.help = true;
    else if (!tok.startsWith("--")) words.push(tok);
    else {
      const eq = tok.indexOf("=");
      const name = tok.slice(2, eq < 0 ? undefined : eq);
      if (BOOL_FLAGS.has(name) && eq < 0) flags[name] = true;
      else if (VALUE_FLAGS.has(name)) {
        const value = eq < 0 ? argv[++i] : tok.slice(eq + 1);
        if (!value) throw new Error(`--${name} needs a value`);
        flags[name] = value;
      } else throw new Error(`Unknown option: ${tok}`);
    }
  }
  const number = (name, { max = Infinity, whole = false } = {}) => {
    if (flags[name] === undefined) return undefined;
    const n = Number(flags[name]);
    if (!(n > 0) || !Number.isFinite(n) || (whole && !Number.isInteger(n))) {
      throw new Error(`--${name} must be a ${whole ? "whole " : ""}number above 0`);
    }
    return Math.min(n, max);
  };
  if (flags.harness && !SEARCH_HARNESSES.includes(flags.harness)) {
    throw new Error(`--harness must be one of: ${SEARCH_HARNESSES.join(", ")}`);
  }
  const query = words.join(" ").trim();
  if (!query && !flags.rebuild && !flags.help) throw new Error("Say what to search for.");
  const maxSeconds = number("max-seconds");
  return {
    help: Boolean(flags.help),
    json: Boolean(flags.json),
    query,
    askedBy: flags["asked-by"], // set by the MCP tool; not in the usage text
    options: {
      project: flags.project,
      harness: flags.harness,
      days: number("days"),
      limit: number("limit", { max: 100, whole: true }) ?? 10,
      rebuild: Boolean(flags.rebuild),
      maxMs: maxSeconds === undefined ? undefined : maxSeconds * 1000,
    },
  };
}

function progressReporter(stream) {
  let last = 0;
  let shown = false;
  return {
    onProgress({ done, total, doneBytes, bytes, elapsedMs }) {
      const now = Date.now();
      if (elapsedMs < 1500 || now - last < (stream.isTTY ? 200 : 10_000)) return;
      last = now;
      shown = true;
      const pct = bytes ? Math.floor((doneBytes / bytes) * 100) : 100;
      const line = `Reading session logs: ${pct}% (${done} of ${total} logs, ${Math.round(elapsedMs / 1000)}s)`;
      stream.write(stream.isTTY ? `\r\x1b[K${line}` : `${line}\n`);
    },
    finish() {
      if (shown && stream.isTTY) stream.write("\r\x1b[K");
    },
  };
}

function formatResult(r, n, color) {
  const bold = color ? "\x1b[1m" : "";
  const dim = color ? "\x1b[2m" : "";
  const off = color ? "\x1b[0m" : "";
  const when = new Date(r.date).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
  const body = r.marked.replace(/\s+/g, " ").trim().replaceAll("\x01", bold).replaceAll("\x02", off);
  const more = r.matches_in_session > 1 ? ` · ${r.matches_in_session} matching messages` : "";
  const lines = [
    `${n}. ${bold}${when}${off} · ${r.harness} · ${r.folder ?? "folder unknown"}${more}`,
    `   ${r.role === "user" ? "You" : "Agent"}: ${body}`,
  ];
  if (r.resume) lines.push(`   ${dim}Reopen:${off} ${r.resume}`);
  else lines.push(`   ${dim}The original log has been deleted, so this session cannot be reopened.${off}`);
  if (r.resume && !r.folder_exists && r.start_folder) {
    lines.push(`   ${dim}Its folder is gone${r.harness === "claude" ? "; the command makes it again, empty" : ""}.${off}`);
  }
  return lines.join("\n");
}

export async function runSearch(argv, { stdout = process.stdout, stderr = process.stderr, env = process.env } = {}) {
  let args;
  try {
    args = parseSearchArgs(argv);
  } catch (err) {
    stderr.write(`${errText(err)}\n\n${SEARCH_USAGE}\n`);
    return 2;
  }
  if (args.help) {
    stdout.write(`${SEARCH_USAGE}\n`);
    return 0;
  }
  const progress = progressReporter(stderr);
  let res;
  try {
    // Leave out the session that is asking: its own question would be the best match.
    const excludeSession = env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || undefined;
    const askedBy = args.askedBy && { harness: args.askedBy, cwd: process.cwd() };
    res = await searchSessions(args.query, { ...args.options, env, excludeSession, askedBy, onProgress: progress.onProgress });
  } catch (err) {
    progress.finish();
    stderr.write(`Search failed: ${errText(err)}\n`);
    return 1;
  }
  progress.finish();

  if (args.json) {
    const results = res.results.map(({ marked, ...r }) => r);
    stdout.write(`${JSON.stringify({ ...res, results }, null, 2)}\n`);
    return 0;
  }
  const { index } = res;
  if (args.query) {
    const color = Boolean(stdout.isTTY) && !env.NO_COLOR;
    if (!res.count) stdout.write("No past session matches that.\n");
    else stdout.write(`${res.results.map((r, i) => formatResult(r, i + 1, color)).join("\n\n")}\n`);
  } else {
    stdout.write(`Index built in ${(index.update_ms / 1000).toFixed(1)}s: ${index.messages} messages from ${index.sessions} sessions.\n`);
  }
  if (!index.complete) stderr.write(`\n${index.logs_pending} logs are not indexed yet. Run the search again to continue.\n`);
  return 0;
}
