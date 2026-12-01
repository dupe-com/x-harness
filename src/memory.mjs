/**
 * Cross-harness project memory & handoffs:
 *  - Canonical memory store: ~/.agents/memory/<repo-id>/ (keyed by git origin remote or
 *    git-common-dir hash so every worktree of a repo shares one memory directory).
 *  - Symlinks ~/.claude/projects/<slug>/memory -> ~/.agents/memory/<repo-id> with
 *    zero-data-loss migration of any existing memory files.
 *  - Formats MEMORY.md + resolved base path for SessionStart injection on harnesses that
 *    don't auto-load Claude memory (Antigravity, Codex).
 *  - Dual Claude/Agy PreToolUse budget guard preventing silent MEMORY.md truncation
 *    (<= 140 lines and <= 17510 bytes; shrinking an over-budget file is always allowed).
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { detectGitContext, worktreeFolderOf, worktreeRootOf } from "./workstream.mjs";

export const MEMORY_MAX_BYTES = 17510; // ~17.1KB target (under Claude's ~24.4KB hard read limit)
export const MEMORY_MAX_LINES = 140;

function normalizeReal(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function sanitizeRepoId(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, "")
    .replace(/^[a-z]+:\/\/[^@]*@?/i, "")
    .replace(/^git@/, "")
    .replace(/^github\.com[:/]/i, "")
    .replace(/^gitlab\.com[:/]/i, "")
    .replace(/^bitbucket\.org[:/]/i, "")
    .replace(/[:/\\]+/g, "--")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

export function resolveRepoId(cwd = process.cwd()) {
  const abs = normalizeReal(cwd);
  // 1. Prefer canonical origin remote URL (shared across all clones and worktrees)
  try {
    const remote = spawnSync("git", ["-C", abs, "remote", "get-url", "origin"], {
      encoding: "utf8",
      timeout: 1500,
    });
    if (remote.status === 0 && remote.stdout.trim()) {
      const id = sanitizeRepoId(remote.stdout.trim());
      if (id) return id;
    }
  } catch {
    // Fall through
  }

  // 2. Fallback: git common dir (shared across all local worktrees even without a remote)
  const gitCtx = detectGitContext(abs);
  if (gitCtx.gitCommonDir) {
    const commonReal = normalizeReal(gitCtx.gitCommonDir);
    const rootName = basename(basename(commonReal) === ".git" ? dirname(commonReal) : commonReal);
    const hash = createHash("sha256").update(commonReal).digest("hex").slice(0, 8);
    return `${sanitizeRepoId(rootName) || "repo"}-${hash}`;
  }

  // 3. Fallback: non-git directory
  const hash = createHash("sha256").update(abs).digest("hex").slice(0, 8);
  return `${sanitizeRepoId(basename(abs)) || "dir"}-${hash}`;
}

export function claudeProjectSlug(dirPath) {
  return normalizeReal(dirPath).replace(/[/.\\]/g, "-");
}

export function resolveCanonicalMemoryRoot(home = homedir()) {
  if (process.env.X_HARNESS_MEMORY_DIR) return process.env.X_HARNESS_MEMORY_DIR;
  return join(home, ".agents", "memory");
}

export function resolveCanonicalMemoryDir({ cwd = process.cwd(), home = homedir() } = {}) {
  const repoId = resolveRepoId(cwd);
  return {
    repoId,
    dir: join(resolveCanonicalMemoryRoot(home), repoId),
  };
}

function listTopicFiles(dir) {
  if (!existsSync(dir)) return [];
  try {
    return readdirSync(dir)
      .filter((f) => f.endsWith(".md") && f !== "MEMORY.md")
      .sort();
  } catch {
    return [];
  }
}

/**
 * Find the active memory directory for `cwd`:
 *  1. Canonical ~/.agents/memory/<repo-id>/ if it contains MEMORY.md (or topic files)
 *  2. Fallback to existing ~/.claude/projects/<slug>/memory/ (worktree cwd or worktree root)
 *     so Agy/Codex sessions immediately get existing Claude memory even before running `memory link`.
 */
export function getMemoryInfo({ cwd = process.cwd(), home = homedir() } = {}) {
  const { repoId, dir: canonicalDir } = resolveCanonicalMemoryDir({ cwd, home });
  const gitCtx = detectGitContext(cwd);
  const wtRoot = worktreeRootOf(cwd, gitCtx.gitCommonDir);

  const claudeSlugCwd = claudeProjectSlug(cwd);
  const claudeMemCwd = join(home, ".claude", "projects", claudeSlugCwd, "memory");
  const claudeSlugRoot = claudeProjectSlug(wtRoot);
  const claudeMemRoot = join(home, ".claude", "projects", claudeSlugRoot, "memory");
  const claudeSlugMain = claudeProjectSlug(join(wtRoot, "branches", "main"));
  const claudeMemMain = join(home, ".claude", "projects", claudeSlugMain, "memory");

  let activeDir = canonicalDir;
  let source = "canonical";

  if (!existsSync(join(canonicalDir, "MEMORY.md"))) {
    if (existsSync(join(claudeMemCwd, "MEMORY.md"))) {
      activeDir = claudeMemCwd;
      source = "claude-cwd";
    } else if (existsSync(join(claudeMemMain, "MEMORY.md"))) {
      activeDir = claudeMemMain;
      source = "claude-main";
    } else if (existsSync(join(claudeMemRoot, "MEMORY.md"))) {
      activeDir = claudeMemRoot;
      source = "claude-root";
    }
  }

  const resolvedDir = existsSync(activeDir) ? normalizeReal(activeDir) : activeDir;
  const indexPath = join(resolvedDir, "MEMORY.md");
  const hasIndex = existsSync(indexPath);
  const indexContent = hasIndex ? readFileSync(indexPath, "utf8") : null;
  const topicFiles = listTopicFiles(resolvedDir);

  let claudeLinkStatus = "unlinked";
  try {
    const st = lstatSync(claudeMemCwd);
    if (st.isSymbolicLink()) {
      claudeLinkStatus =
        existsSync(canonicalDir) && normalizeReal(claudeMemCwd) === normalizeReal(canonicalDir)
          ? "linked"
          : `symlink(${readlinkSync(claudeMemCwd)})`;
    } else if (st.isDirectory()) {
      claudeLinkStatus = "directory";
    }
  } catch {
    claudeLinkStatus = "absent";
  }

  return {
    repo_id: repoId,
    canonical_dir: canonicalDir,
    active_dir: resolvedDir,
    source,
    index_path: hasIndex ? indexPath : null,
    index_lines: indexContent !== null ? indexContent.split("\n").length : 0,
    index_bytes: indexContent !== null ? Buffer.byteLength(indexContent, "utf8") : 0,
    topic_files: topicFiles,
    claude_memory_path: claudeMemCwd,
    claude_link_status: claudeLinkStatus,
    index_content: indexContent,
  };
}

/**
 * Migrate any existing files from a directory into `canonicalDir` without clobbering.
 * Colliding files with differing contents are preserved under `<base>.migrated-<tag><ext>`.
 */
function mergeMemoryDirIntoCanonical(srcDir, canonicalDir, tag) {
  const migrated = [];
  if (!existsSync(srcDir)) return migrated;
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const srcFile = join(srcDir, entry.name);
    const dstFile = join(canonicalDir, entry.name);
    if (!existsSync(dstFile)) {
      copyFileSync(srcFile, dstFile);
      migrated.push({ from: srcFile, to: dstFile, collision: false });
      continue;
    }
    const a = readFileSync(srcFile);
    const b = readFileSync(dstFile);
    if (a.equals(b)) continue;
    const dot = entry.name.lastIndexOf(".");
    const altName =
      dot > 0
        ? `${entry.name.slice(0, dot)}.migrated-${tag}${entry.name.slice(dot)}`
        : `${entry.name}.migrated-${tag}`;
    const altDst = join(canonicalDir, altName);
    copyFileSync(srcFile, altDst);
    migrated.push({ from: srcFile, to: altDst, collision: true });
  }
  return migrated;
}

/**
 * Ensure canonical ~/.agents/memory/<repo-id>/ exists and symlink ~/.claude/projects/<slug>/memory to it,
 * migrating any existing files non-destructively first.
 */
export function linkProjectMemory({ cwd = process.cwd(), home = homedir() } = {}) {
  const { repoId, dir: canonicalDir } = resolveCanonicalMemoryDir({ cwd, home });
  mkdirSync(canonicalDir, { recursive: true });
  const canonicalReal = normalizeReal(canonicalDir);

  const slug = claudeProjectSlug(cwd);
  const claudeMemDir = join(home, ".claude", "projects", slug, "memory");
  mkdirSync(dirname(claudeMemDir), { recursive: true });

  let stat = null;
  try {
    stat = lstatSync(claudeMemDir);
  } catch {
    stat = null;
  }

  const migrated = [];
  if (stat) {
    try {
      if (realpathSync(claudeMemDir) === canonicalReal) {
        return {
          repo_id: repoId,
          canonical_dir: canonicalDir,
          claude_memory_path: claudeMemDir,
          status: "already_linked",
          target: stat.isSymbolicLink() ? readlinkSync(claudeMemDir) : null,
          migrated,
        };
      }
    } catch {
      // Broken symlink — recreate below
    }

    if (stat.isSymbolicLink()) {
      unlinkSync(claudeMemDir);
    } else if (stat.isDirectory()) {
      const tag = slug.slice(-16).replace(/[^a-z0-9_-]/gi, "") || "prev";
      migrated.push(...mergeMemoryDirIntoCanonical(claudeMemDir, canonicalDir, tag));
      rmSync(claudeMemDir, { recursive: true, force: true });
    }
  }

  const homeReal = normalizeReal(home);
  const parentReal = normalizeReal(dirname(claudeMemDir));
  const expectedParent = resolve(homeReal, relative(resolve(home), resolve(dirname(claudeMemDir))));
  const target =
    parentReal !== expectedParent
      ? relative(parentReal, canonicalReal)
      : relative(resolve(dirname(claudeMemDir)), resolve(canonicalDir));

  symlinkSync(target, claudeMemDir, "dir");
  return {
    repo_id: repoId,
    canonical_dir: canonicalDir,
    claude_memory_path: claudeMemDir,
    status: "linked",
    target,
    migrated,
  };
}

export function formatMemorySessionContext({ cwd = process.cwd(), home = homedir() } = {}) {
  const info = getMemoryInfo({ cwd, home });
  if (!info.index_content || !info.index_content.trim()) return null;

  const lines = [
    `[x-harness memory] Repo: ${info.repo_id}`,
    `Memory directory: ${info.active_dir}`,
  ];
  if (info.topic_files.length > 0 && info.topic_files.length <= 25) {
    lines.push(
      `Topic files (${info.topic_files.length}): ${info.topic_files.join(", ")} (read via ${info.active_dir}/<file>)`
    );
  } else if (info.topic_files.length > 25) {
    lines.push(
      `Topic files: ${info.topic_files.length} markdown files in ${info.active_dir} (indexed below — read via ${info.active_dir}/<file>)`
    );
  }
  lines.push("", info.index_content.trim());
  return lines.join("\n");
}

export function isMemoryIndexPath(filePath) {
  if (!filePath) return false;
  const norm = String(filePath).replace(/\\/g, "/");
  return /\/memory\/MEMORY\.md$/i.test(norm) || /\/\.agents\/memory\/[^/]+\/MEMORY\.md$/i.test(norm);
}

/**
 * Evaluate a PreToolUse write/edit payload from either Claude Code or Antigravity
 * against the MEMORY.md line/byte budget. Never deadlocks: writes that shrink an
 * already over-budget file are always permitted.
 */
export function evaluateMemoryBudget({ harness = "agy", payload = {} } = {}) {
  let toolName = "";
  let filePath = "";
  let isWrite = false;
  let isEdit = false;
  let content = "";
  let oldStr = "";
  let newStr = "";
  let replaceAll = false;
  let append = false;

  if (harness === "claude" || payload.tool_name) {
    toolName = String(payload.tool_name || "");
    const inp = payload.tool_input || {};
    filePath = String(inp.file_path || "");
    isWrite = toolName === "Write";
    isEdit = toolName === "Edit";
    content = String(inp.content ?? "");
    oldStr = String(inp.old_string ?? "");
    newStr = String(inp.new_string ?? "");
    replaceAll = Boolean(inp.replace_all);
  } else {
    const tc = payload.toolCall || {};
    toolName = String(tc.name || "");
    const args = tc.args || {};
    filePath = String(args.Path || "");
    isWrite = toolName === "write_file";
    isEdit = toolName === "edit_file";
    content = String(args.Content ?? "");
    oldStr = String(args.Target ?? "");
    newStr = String(args.Replacement ?? "");
    append = Boolean(args.Append);
  }

  if ((!isWrite && !isEdit) || !isMemoryIndexPath(filePath)) {
    return { allowed: true };
  }

  let curBytes = 0;
  let curLines = 0;
  let curContent = "";
  if (existsSync(filePath)) {
    curContent = readFileSync(filePath, "utf8");
    curBytes = Buffer.byteLength(curContent, "utf8");
    curLines = curContent === "" ? 0 : curContent.split("\n").length;
  }

  let newBytes = curBytes;
  let newLines = curLines;

  if (isWrite) {
    const finalContent = append ? `${curContent}${content}` : content;
    newBytes = Buffer.byteLength(finalContent, "utf8");
    newLines = finalContent === "" ? 0 : finalContent.split("\n").length;
  } else if (isEdit) {
    if (replaceAll || (harness === "agy" && oldStr && curContent.split(oldStr).length > 2)) {
      const updated = oldStr ? curContent.split(oldStr).join(newStr) : curContent;
      newBytes = Buffer.byteLength(updated, "utf8");
      newLines = updated === "" ? 0 : updated.split("\n").length;
    } else {
      const oldBytes = Buffer.byteLength(oldStr, "utf8");
      const addBytes = Buffer.byteLength(newStr, "utf8");
      const oldNl = oldStr.split("\n").length - 1;
      const addNl = newStr.split("\n").length - 1;
      newBytes = curBytes - oldBytes + addBytes;
      newLines = curLines - oldNl + addNl;
    }
  }

  if (newBytes <= MEMORY_MAX_BYTES && newLines <= MEMORY_MAX_LINES) {
    return { allowed: true, newBytes, newLines };
  }

  // Allow compaction edits that strictly reduce both or reduce whichever dimension is over budget
  if (curBytes > 0 && newBytes <= curBytes && newLines <= curLines && (newBytes < curBytes || newLines < curLines)) {
    return { allowed: true, newBytes, newLines };
  }

  return {
    allowed: false,
    newBytes,
    newLines,
    reason: `MEMORY.md budget exceeded (${newLines} lines / ${newBytes} bytes; limit is ${MEMORY_MAX_LINES} lines / ${MEMORY_MAX_BYTES} bytes). Move detailed notes into a topic file in the same memory directory and keep MEMORY.md as a concise index.`,
  };
}

/**
 * Locate canonical cross-harness handoff note for `cwd` (checks ~/.agents/handoffs/
 * first, then falls back to ~/.claude/handoffs/).
 */
export function findHandoffForCwd({ cwd = process.cwd(), home = homedir(), maxAgeHours = 24 } = {}) {
  const dirs = [join(home, ".agents", "handoffs"), join(home, ".claude", "handoffs")];
  const folder = worktreeFolderOf(cwd);
  const slug = claudeProjectSlug(cwd);
  const candidates = [
    `${slug}.md`,
    `${folder}.md`,
    `${slug.replace(/^-/, "")}.md`,
  ];

  const now = Date.now();
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;

  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    for (const file of candidates) {
      const full = join(dir, file);
      if (!existsSync(full)) continue;
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        const ageMs = now - st.mtimeMs;
        return {
          path: normalizeReal(full),
          age_ms: ageMs,
          fresh: ageMs <= maxAgeMs,
          content: readFileSync(full, "utf8"),
        };
      } catch {
        // Ignore unreadable
      }
    }
  }
  return null;
}
