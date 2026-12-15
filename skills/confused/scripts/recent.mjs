#!/usr/bin/env node
// Print what the user typed and the agent's last replies in the most recent sessions run in a
// folder, across Claude Code accounts and Codex. Sessions in exactly this folder come first;
// sessions in folders inside it are used only when there are none. Read-only.
// Usage: recent.mjs [--cwd <dir>] [--limit 3] [--days 30] [--exclude <session id>]
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback;
};
let cwd = opt("cwd", "");
if (!cwd) {
  try {
    cwd = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    cwd = process.cwd();
  }
}
cwd = resolve(cwd);
const limit = Number(opt("limit", "3"));
const days = Number(opt("days", "30"));
const since = Date.now() - days * 86400_000;
const exclude = opt("exclude", process.env.CLAUDE_CODE_SESSION_ID || "");
const home = homedir();

const inFolder = (dir) => typeof dir === "string" && (dir === cwd || dir.startsWith(cwd + "/"));
const clip = (s, n) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? one.slice(0, n) + " …[cut]" : one;
};
const parse = (text) =>
  text.split("\n").filter(Boolean).map((l) => {
    try { return JSON.parse(l); } catch { return null; }
  }).filter(Boolean);
const readRows = (file) => {
  try { return parse(readFileSync(file, "utf8")); } catch { return []; }
};
// The first line of a file, read in chunks until its newline (Codex's first line is large).
const firstLine = (file, max = 8 * 1024 * 1024) => {
  let fd;
  try {
    fd = openSync(file, "r");
    const chunks = [];
    let total = 0;
    const buf = Buffer.alloc(262144);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) break;
      const nl = buf.subarray(0, n).indexOf(10);
      chunks.push(Buffer.from(buf.subarray(0, nl >= 0 ? nl : n)));
      total += n;
      if (nl >= 0 || total >= max) break;
    }
    return Buffer.concat(chunks).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
const mtime = (f) => { try { return statSync(f).mtimeMs; } catch { return 0; } };
const seen = new Set();
const firstTime = (file) => {
  let real = file;
  try { real = realpathSync(file); } catch {}
  if (seen.has(real)) return false;
  seen.add(real);
  return true;
};

// Candidate files, newest first. Nothing is read in full until it is needed.
const candidates = [];

// Claude Code: every config folder that has projects/ (~/.claude, ~/.claude-personal, ...).
const claudeRoots = new Set(
  readdirSync(home).filter((d) => d.startsWith(".claude")).map((d) => join(home, d)),
);
if (process.env.CLAUDE_CONFIG_DIR) claudeRoots.add(resolve(process.env.CLAUDE_CONFIG_DIR));
const toSlug = (dir) => dir.replace(/[^A-Za-z0-9]/g, "-");
const slug = toSlug(cwd);
// A session can start in one folder and move into this one (EnterWorktree, or a cd). Claude Code
// files its log under the folder it started in, usually the repo's main checkout, so look there too.
const otherSlugs = new Set();
try {
  const list = execFileSync("git", ["-C", cwd, "worktree", "list", "--porcelain"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const main = list.split("\n").find((l) => l.startsWith("worktree "))?.slice(9);
  if (main && main !== cwd) otherSlugs.add(toSlug(main));
} catch {}
for (const root of claudeRoots) {
  const projects = join(root, "projects");
  if (!existsSync(projects)) continue;
  for (const dir of readdirSync(projects)) {
    const moved = otherSlugs.has(dir);
    if (!dir.startsWith(slug) && !moved) continue;
    let files = [];
    try { files = readdirSync(join(projects, dir)).filter((f) => f.endsWith(".jsonl")); } catch { continue; }
    for (const f of files) {
      const file = join(projects, dir, f);
      const m = mtime(file);
      if (basename(f, ".jsonl") === exclude || m < since || !firstTime(file)) continue;
      candidates.push({ kind: "claude", root, file, m, sameDir: dir === slug, moved: moved && !dir.startsWith(slug) });
    }
  }
}

// Codex: ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl; the folder is in the session_meta line.
const walk = (dir) => {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".jsonl")) {
      const m = mtime(p);
      if (m >= since) candidates.push({ kind: "codex", file: p, m });
    }
  }
};
walk(join(home, ".codex", "sessions"));
candidates.sort((a, b) => b.m - a.m);

const readClaude = (c) => {
  const rows = readRows(c.file);
  const cwds = rows.map((r) => r.cwd).filter(Boolean);
  // Where the session worked: this folder if it was ever in it exactly, else the first folder
  // inside it, else where it started.
  const where = cwds.find((d) => d === cwd) ?? cwds.find(inFolder) ?? cwds[0];
  const s = { harness: `claude (${basename(c.root)})`, id: basename(c.file, ".jsonl"), where, typed: [], replies: [] };
  for (const r of rows) {
    if (r.timestamp) { s.first ??= r.timestamp; s.last = r.timestamp; }
    if (r.isSidechain) continue;
    if (r.type === "user" && typeof r.message?.content === "string" && !r.isMeta) {
      const text = r.message.content;
      const cmd = text.match(/<command-name>([^<]*)<\/command-name>[\s\S]*?(?:<command-args>([^<]*)<\/command-args>)?/);
      if (cmd) s.typed.push({ t: r.timestamp, text: `${cmd[1]} ${cmd[2] || ""}`.trim() });
      else if (!text.startsWith("<")) s.typed.push({ t: r.timestamp, text });
    } else if (r.type === "assistant" && Array.isArray(r.message?.content)) {
      const text = r.message.content.filter((b) => b.type === "text").map((b) => b.text).join("\n").trim();
      if (text) s.replies.push({ t: r.timestamp, text });
    }
  }
  return s;
};
const codexMeta = (c) => {
  const first = parse(firstLine(c.file))[0];
  return first?.type === "session_meta" ? first.payload : null;
};
const readCodex = (c, meta) => {
  const s = { harness: "codex", id: meta.id, where: meta.cwd, typed: [], replies: [] };
  for (const r of readRows(c.file)) {
    if (r.timestamp) { s.first ??= r.timestamp; s.last = r.timestamp; }
    const p = r.payload;
    if (r.type !== "response_item" || p?.type !== "message") continue;
    const text = (p.content || []).map((b) => b.text || "").join("\n").trim();
    if (!text) continue;
    if (p.role === "user" && !text.startsWith("<") && !text.startsWith("# AGENTS.md")) s.typed.push({ t: r.timestamp, text });
    if (p.role === "assistant") s.replies.push({ t: r.timestamp, text });
  }
  return s;
};

// First pass: this exact folder. Second pass, only if that found nothing: folders inside it.
const collect = (exact) => {
  const out = [];
  for (const c of candidates) {
    if (out.length >= limit) break;
    let s;
    if (c.kind === "claude") {
      if (exact && !c.sameDir && !c.moved) continue;
      if (c.moved && !readFileSync(c.file, "utf8").includes(`"cwd":${JSON.stringify(cwd)}`)) continue;
      s = readClaude(c);
    } else {
      const meta = codexMeta(c);
      if (!meta || meta.id === exclude || !inFolder(meta.cwd) || (exact && meta.cwd !== cwd)) continue;
      s = readCodex(c, meta);
    }
    if (!inFolder(s.where) || (exact ? s.where !== cwd : s.where === cwd)) continue;
    if (s.typed.length || s.replies.length) out.push(s);
  }
  return out;
};
let shown = collect(true);
if (!shown.length) shown = collect(false);

const local = (t) => (t ? new Date(t).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) : "?");
console.log(`# Recent sessions in ${cwd} (newest first, last ${days} days, this session left out)`);
if (!shown.length) console.log("\nNo earlier sessions found for this folder.");
for (const s of shown) {
  console.log(`\n## ${s.harness} session ${s.id.slice(0, 8)}: ${local(s.first)} to ${local(s.last)}`);
  if (s.where !== cwd) console.log(`Folder: ${s.where}`);
  const typed = s.typed.slice(-30);
  if (s.typed.length > typed.length) console.log(`(${s.typed.length - typed.length} earlier user messages left out)`);
  for (const m of typed) console.log(`[${local(m.t)}] USER: ${clip(m.text, 500)}`);
  console.log("Last agent replies:");
  for (const m of s.replies.slice(-4)) console.log(`[${local(m.t)}] AGENT: ${clip(m.text, 1500)}`);
}
