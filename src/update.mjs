/**
 * Self-update / upgrade flow for x-harness:
 * - Fetches latest changes from the git remote (read-only on --check / --dry-run)
 * - Extracts release notes from CHANGELOG.md between the installed commit and target ref
 * - Previews local changes (skills, hooks/MCP, VS Code/Cursor wake extension, CLI shim)
 * - Safely fast-forwards the checkout (git merge --ff-only) and spawns the updated `init`
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveDataDir } from "./db.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_PKG_ROOT = resolve(__dirname, "..");
const VSCODE_EXT_DIR_NAME = "dupe.x-harness-wake-0.1.0";
const INSTALL_STATE_FILE = "install-state.json";

export const UPDATE_KNOWN_FLAGS = new Set([
  "--check",
  "--dry-run",
  "--no-pull",
  "--no-init",
  "--json",
  "--only",
  "--no-hooks",
  "--no-skill",
  "--no-bin",
  "--no-vscode-ext",
  "--no-statusline",
  "--force-statusline",
  "--help",
  "-h",
]);

export function findUnknownUpdateArgs(argv) {
  const unknown = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === "--only") {
      if (!argv[i + 1] || argv[i + 1].startsWith("-")) unknown.push("--only (missing value)");
      else i++;
      continue;
    }
    if (!UPDATE_KNOWN_FLAGS.has(tok)) unknown.push(tok);
  }
  return unknown;
}

export const UPDATE_USAGE = `Usage: x-harness update [options]
       x-harness upgrade [options]

Fetch the latest x-harness, show what changed since your current version,
fast-forward the repo checkout, and re-run 'x-harness init' to refresh hooks,
skills, MCP configs, and extensions.

Options:
  --check, --dry-run   Preview available updates and release notes without changing anything
  --no-pull            Skip git fetch/pull; only sync local harness setup and show changes
  --no-init            Pull the latest repo changes without re-running 'x-harness init'
  --json               Output machine-readable JSON summary
  --only <harnesses>   Pass through to init (e.g. --only agy,claude,codex)
  --no-hooks           Pass through to init
  --no-skill           Pass through to init
  --no-bin             Pass through to init
  --no-vscode-ext      Pass through to init
  --no-statusline      Pass through to init
  -h, --help           Show this help`;

function runGit(pkgRoot, args, { timeout = 15000, gitDir = null, trimStdout = true } = {}) {
  const gitArgs = gitDir ? [`--git-dir=${gitDir}`, ...args] : args;
  const res = spawnSync("git", gitArgs, {
    cwd: pkgRoot,
    encoding: "utf8",
    timeout,
    maxBuffer: 8 * 1024 * 1024,
  });
  const rawStdout = res.stdout || "";
  return {
    ok: res.status === 0 && !res.error,
    status: res.status ?? 1,
    stdout: trimStdout ? rawStdout.trim() : rawStdout,
    stderr: (res.stderr || "").trim(),
    error: res.error || null,
  };
}

export function readPackageVersion(pkgRoot = DEFAULT_PKG_ROOT) {
  try {
    const raw = readFileSync(join(pkgRoot, "package.json"), "utf8");
    const parsed = JSON.parse(raw);
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "unknown";
  } catch {
    return "unknown";
  }
}

export function readVersionAtRef(pkgRoot, ref, { gitDir = null } = {}) {
  const res = runGit(pkgRoot, ["show", `${ref}:package.json`], { gitDir });
  if (!res.ok || !res.stdout) return null;
  try {
    const parsed = JSON.parse(res.stdout);
    return typeof parsed.version === "string" ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

export function readFileAtRef(pkgRoot, ref, relPath, { gitDir = null } = {}) {
  const res = runGit(pkgRoot, ["show", `${ref}:${relPath}`], { gitDir });
  if (!res.ok) return null;
  return res.stdout;
}

export function getGitInfo(pkgRoot = DEFAULT_PKG_ROOT) {
  const inside = runGit(pkgRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout !== "true") {
    return { isGitRepo: false };
  }
  const headRes = runGit(pkgRoot, ["rev-parse", "HEAD"]);
  const shortRes = runGit(pkgRoot, ["rev-parse", "--short", "HEAD"]);
  const branchRes = runGit(pkgRoot, ["symbolic-ref", "--short", "HEAD"]);
  const upstreamRes = runGit(pkgRoot, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  const dirtyRes = runGit(pkgRoot, ["status", "--porcelain", "--untracked-files=no"]);

  const branch = branchRes.ok && branchRes.stdout ? branchRes.stdout : null;
  let upstream = upstreamRes.ok && upstreamRes.stdout ? upstreamRes.stdout : null;
  let remote = null;
  let upstreamBranch = null;
  let upstreamRef = null;

  if (upstream && upstream.includes("/")) {
    const idx = upstream.indexOf("/");
    remote = upstream.slice(0, idx);
    upstreamBranch = upstream.slice(idx + 1);
    if (branch) {
      const mergeCfg = runGit(pkgRoot, ["config", "--get", `branch.${branch}.merge`]);
      if (mergeCfg.ok && mergeCfg.stdout) upstreamRef = mergeCfg.stdout;
    }
    if (!upstreamRef) upstreamRef = `refs/heads/${upstreamBranch}`;
  } else if (branch) {
    const originCheck = runGit(pkgRoot, ["remote", "get-url", "origin"]);
    if (originCheck.ok) {
      remote = "origin";
      upstreamBranch = branch;
      upstream = `origin/${branch}`;
      upstreamRef = `refs/heads/${branch}`;
    }
  }

  return {
    isGitRepo: true,
    headSha: headRes.ok ? headRes.stdout : null,
    shortSha: shortRes.ok ? shortRes.stdout : null,
    branch,
    detached: !branch,
    upstream,
    remote,
    upstreamBranch,
    upstreamRef,
    dirty: Boolean(dirtyRes.ok && dirtyRes.stdout.length > 0),
    dirtyFiles: dirtyRes.ok && dirtyRes.stdout ? dirtyRes.stdout.split("\n").filter(Boolean) : [],
  };
}

export function resolveInstallStatePath(dataDir = resolveDataDir()) {
  return join(dataDir, INSTALL_STATE_FILE);
}

export function readInstallState({ dataDir = resolveDataDir() } = {}) {
  const path = resolveInstallStatePath(dataDir);
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf8").trim();
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function writeInstallState({ dataDir = resolveDataDir(), pkgRoot = DEFAULT_PKG_ROOT } = {}) {
  const path = resolveInstallStatePath(dataDir);
  const version = readPackageVersion(pkgRoot);
  const git = getGitInfo(pkgRoot);
  const state = {
    version,
    commit: git.isGitRepo ? git.headSha : null,
    short_commit: git.isGitRepo ? git.shortSha : null,
    repo_path: pkgRoot,
    installed_at: new Date().toISOString(),
  };
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  } catch {
    // Non-fatal
  }
  return state;
}

export function compareSemver(a, b) {
  const parse = (v) =>
    String(v || "")
      .replace(/^v/i, "")
      .split("-")[0]
      .split(".")
      .map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

/**
 * Parse Keep-a-Changelog markdown into structured sections/categories/bullets.
 */
export function parseChangelog(markdown) {
  if (!markdown || typeof markdown !== "string") return [];
  const sections = [];
  let currentSection = null;
  let currentCategory = null;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const secMatch = rawLine.match(/^##\s+\[([^\]]+)\](?:\s*-\s*(\S+))?/);
    if (secMatch) {
      currentSection = {
        heading: secMatch[1].trim(),
        date: secMatch[2] ? secMatch[2].trim() : null,
        categories: [],
      };
      sections.push(currentSection);
      currentCategory = null;
      continue;
    }
    if (!currentSection) continue;

    const catMatch = rawLine.match(/^###\s+(.+)$/);
    if (catMatch) {
      currentCategory = { name: catMatch[1].trim(), items: [] };
      currentSection.categories.push(currentCategory);
      continue;
    }

    const bulletMatch = rawLine.match(/^\s*-\s+(.+)$/);
    if (bulletMatch) {
      if (!currentCategory) {
        currentCategory = { name: "Changes", items: [] };
        currentSection.categories.push(currentCategory);
      }
      currentCategory.items.push(bulletMatch[1].trim());
    }
  }
  return sections;
}

function normalizeBullet(text) {
  return String(text || "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractPrNumbersFromText(text) {
  const nums = new Set();
  const str = String(text || "");
  for (const m of str.matchAll(/#(\d+)/g)) {
    nums.add(Number(m[1]));
  }
  return nums;
}

function extractShortShasFromText(text) {
  const shas = new Set();
  const str = String(text || "");
  for (const m of str.matchAll(/\b([0-9a-f]{7,40})\b/g)) {
    shas.add(m[1].slice(0, 7));
  }
  return shas;
}

/**
 * Extract curated release notes between `fromSha` and `toRef`.
 *
 * 1. If CHANGELOG.md existed at `fromSha` and exists at `toRef`, extract newly added or
 *    edited bullets cleanly grouped by section & category.
 * 2. If CHANGELOG.md did not exist at `fromSha` (first update from an older commit),
 *    match bullets in `toRef`'s CHANGELOG.md against PR numbers, commit SHAs, or version
 *    sections newer than `beforeVersion`.
 * 3. If no changelog entries match (e.g. commits did not touch CHANGELOG.md), fall back
 *    to the commit list between `fromSha` and `toRef`.
 */
export function extractReleaseNotes({
  beforeChangelog = null,
  afterChangelog = null,
  beforeVersion = null,
  commits = [],
} = {}) {
  const afterSections = parseChangelog(afterChangelog);

  // Path 1: Both commits have CHANGELOG.md — diff bullets directly.
  if (beforeChangelog && afterChangelog) {
    const beforeSet = new Set();
    for (const sec of parseChangelog(beforeChangelog)) {
      for (const cat of sec.categories) {
        for (const item of cat.items) beforeSet.add(normalizeBullet(item));
      }
    }
    const entries = [];
    for (const sec of afterSections) {
      const categories = [];
      for (const cat of sec.categories) {
        const added = cat.items.filter((item) => !beforeSet.has(normalizeBullet(item)));
        if (added.length > 0) categories.push({ name: cat.name, items: added });
      }
      if (categories.length > 0) {
        entries.push({ heading: sec.heading, date: sec.date, categories });
      }
    }
    if (entries.length > 0) {
      return { source: "changelog-diff", entries, commits };
    }
  }

  // Path 2: First update from a pre-CHANGELOG commit — match against PRs/commits/versions in range.
  if (!beforeChangelog && afterChangelog && commits.length > 0) {
    const prSet = new Set();
    const shaSet = new Set();
    for (const c of commits) {
      if (c.sha) shaSet.add(String(c.sha).slice(0, 7));
      for (const pr of extractPrNumbersFromText(c.subject)) prSet.add(pr);
    }

    const entries = [];
    for (const sec of afterSections) {
      const isSemver = /^\d+\.\d+\.\d+/.test(sec.heading);
      const isNewerSection =
        isSemver && beforeVersion && /^\d+\.\d+\.\d+/.test(beforeVersion) && compareSemver(sec.heading, beforeVersion) > 0;
      const isOlderOrSameSemver =
        isSemver && beforeVersion && /^\d+\.\d+\.\d+/.test(beforeVersion) && compareSemver(sec.heading, beforeVersion) <= 0;

      if (isOlderOrSameSemver) continue;

      const categories = [];
      for (const cat of sec.categories) {
        const matched = [];
        for (const item of cat.items) {
          if (isNewerSection) {
            matched.push(item);
            continue;
          }
          const itemPrs = extractPrNumbersFromText(item);
          const itemShas = extractShortShasFromText(item);
          const prHit = [...itemPrs].some((n) => prSet.has(n));
          const shaHit = [...itemShas].some((s) => shaSet.has(s));
          // Also include unreferenced bullets under [Unreleased] (e.g. the commit introducing CHANGELOG.md itself).
          const unreferencedUnreleased = sec.heading.toLowerCase() === "unreleased" && itemPrs.size === 0 && itemShas.size === 0;
          if (prHit || shaHit || unreferencedUnreleased) {
            matched.push(item);
          }
        }
        if (matched.length > 0) categories.push({ name: cat.name, items: matched });
      }
      if (categories.length > 0) {
        entries.push({ heading: sec.heading, date: sec.date, categories });
      }
    }
    if (entries.length > 0) {
      return { source: "changelog-matched", entries, commits };
    }
  }

  // Path 3: Fallback to commit subjects.
  return { source: "git-log", entries: [], commits };
}

export function getCommitsBetween(pkgRoot, fromSha, toRef, { gitDir = null } = {}) {
  if (!fromSha || !toRef || fromSha === toRef) return [];
  const res = runGit(pkgRoot, ["log", "--no-merges", "--format=%h\t%ad\t%s", "--date=short", `${fromSha}..${toRef}`], {
    gitDir,
  });
  if (!res.ok || !res.stdout) return [];
  return res.stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, date, ...subjectParts] = line.split("\t");
      return { sha, date, subject: subjectParts.join("\t") };
    });
}

export function getChangedFilesBetween(pkgRoot, fromSha, toRef, { gitDir = null } = {}) {
  if (!fromSha || !toRef || fromSha === toRef) return [];
  const res = runGit(pkgRoot, ["diff", "--name-only", `${fromSha}..${toRef}`], { gitDir });
  if (!res.ok || !res.stdout) return [];
  return res.stdout.split("\n").filter(Boolean);
}

function detectObjectFormat(pkgRoot, { gitDir = null } = {}) {
  const res = runGit(pkgRoot, ["rev-parse", "--show-object-format"], { gitDir });
  return res.ok && res.stdout === "sha256" ? "sha256" : "sha1";
}

function gitBlobHash(buf, objectFormat = "sha1") {
  const algo = objectFormat === "sha256" ? "sha256" : "sha1";
  const header = Buffer.from(`blob ${buf.length}\0`, "utf8");
  return createHash(algo).update(header).update(buf).digest("hex");
}

function hashDiskFile(filePath, objectFormat = "sha1") {
  if (!existsSync(filePath)) return null;
  try {
    if (!statSync(filePath).isFile()) return null;
    return gitBlobHash(readFileSync(filePath), objectFormat);
  } catch {
    return null;
  }
}

function listFilesUnderDir(rootDir, baseRel = "", objectFormat = "sha1") {
  const out = new Map();
  if (!existsSync(rootDir)) return out;
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    const abs = join(rootDir, entry.name);
    const rel = baseRel ? `${baseRel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      for (const [k, v] of listFilesUnderDir(abs, rel, objectFormat)) out.set(k, v);
    } else if (entry.isFile()) {
      out.set(rel, hashDiskFile(abs, objectFormat));
    }
  }
  return out;
}

function listGitTreeFiles(pkgRoot, ref, subdir, { gitDir = null, objectFormat = "sha1" } = {}) {
  const res = runGit(pkgRoot, ["ls-tree", "-r", ref, "--", subdir], { gitDir });
  if (!res.ok) return null;
  const hashLen = objectFormat === "sha256" ? 64 : 40;
  const lineRe = new RegExp(`^\\d+\\s+blob\\s+([0-9a-f]{${hashLen}})\\t(.+)$`);
  const out = new Map();
  for (const line of res.stdout.split("\n")) {
    if (!line) continue;
    const m = line.match(lineRe);
    if (!m) continue;
    const [, hash, fullPath] = m;
    const prefix = `${subdir}/`;
    if (fullPath.startsWith(prefix)) {
      out.set(fullPath.slice(prefix.length), hash);
    }
  }
  return out;
}

/**
 * Inspect what `x-harness init` would add or update on this machine for a given target ref (or working tree).
 */
export function inspectLocalDiff({
  pkgRoot = DEFAULT_PKG_ROOT,
  toRef = null,
  gitDir = null,
  home = homedir(),
  harnessSpecs = null,
  selectedHarnesses = null,
  changedFiles = [],
  flags = {},
} = {}) {
  const objectFormat = toRef ? detectObjectFormat(pkgRoot, { gitDir }) : "sha1";
  const skillFiles = toRef
    ? listGitTreeFiles(pkgRoot, toRef, "skills", { gitDir, objectFormat })
    : listFilesUnderDir(join(pkgRoot, "skills"), "", objectFormat);
  const skillsByName = new Map();
  if (skillFiles) {
    for (const [rel, hash] of skillFiles.entries()) {
      const idx = rel.indexOf("/");
      if (idx <= 0) continue;
      const skillName = rel.slice(0, idx);
      const subPath = rel.slice(idx + 1);
      if (!skillsByName.has(skillName)) skillsByName.set(skillName, []);
      skillsByName.get(skillName).push({ subPath, hash });
    }
  }

  const skillsAdded = [];
  const skillsUpdated = [];
  const skillsUnchanged = [];

  if (!flags["no-skill"]) {
    for (const [skillName, files] of [...skillsByName.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (!files.some((f) => f.subPath === "SKILL.md")) continue;
      const destDir = join(home, ".agents", "skills", skillName);
      if (!existsSync(destDir)) {
        skillsAdded.push(skillName);
        continue;
      }
      let differs = false;
      for (const { subPath, hash } of files) {
        const localHash = hashDiskFile(join(destDir, subPath), objectFormat);
        if (localHash !== hash) {
          differs = true;
          break;
        }
      }
      if (differs) skillsUpdated.push(skillName);
      else skillsUnchanged.push(skillName);
    }
  }

  // Harnesses & hooks status
  const harnessesToAdd = [];
  const hooksToUpdate = [];
  const hooksToRefresh = [];
  const cliOrHooksChanged = changedFiles.some((f) => f === "src/cli.mjs" || f.startsWith("hooks/"));

  if (harnessSpecs) {
    const keys = selectedHarnesses || Object.keys(harnessSpecs).filter((k) => existsSync(harnessSpecs[k].detectDir));
    for (const key of keys) {
      const spec = harnessSpecs[key];
      if (!spec) continue;
      if (!spec.isConfigured()) harnessesToAdd.push(spec.label);
      if (!flags["no-hooks"] && typeof spec.isHookConfigured === "function") {
        if (!spec.isHookConfigured()) hooksToUpdate.push(spec.label);
        else if (cliOrHooksChanged) hooksToRefresh.push(spec.label);
      }
    }
  }

  // VS Code / Cursor wake extension diff
  const vscodeExtChanges = [];
  if (!flags["no-vscode-ext"]) {
    const extFiles = toRef
      ? listGitTreeFiles(pkgRoot, toRef, "adapters/vscode-wake", { gitDir, objectFormat })
      : listFilesUnderDir(join(pkgRoot, "adapters", "vscode-wake"), "", objectFormat);
    if (extFiles && extFiles.size > 0) {
      const editors = [
        { editor: "VS Code", root: join(home, ".vscode"), extDir: join(home, ".vscode", "extensions", VSCODE_EXT_DIR_NAME) },
        { editor: "Cursor", root: join(home, ".cursor"), extDir: join(home, ".cursor", "extensions", VSCODE_EXT_DIR_NAME) },
      ];
      for (const ed of editors) {
        if (!existsSync(ed.root)) continue;
        if (!existsSync(ed.extDir)) {
          vscodeExtChanges.push({ editor: ed.editor, status: "add" });
          continue;
        }
        let differs = false;
        for (const [subPath, hash] of extFiles.entries()) {
          if (hashDiskFile(join(ed.extDir, subPath), objectFormat) !== hash) {
            differs = true;
            break;
          }
        }
        if (differs) vscodeExtChanges.push({ editor: ed.editor, status: "update" });
      }
    }
  }

  const contextCoachChanged = changedFiles.some((f) => f.startsWith("mods/context-coach/"));

  const hasChanges =
    skillsAdded.length > 0 ||
    skillsUpdated.length > 0 ||
    harnessesToAdd.length > 0 ||
    hooksToUpdate.length > 0 ||
    hooksToRefresh.length > 0 ||
    vscodeExtChanges.length > 0;

  return {
    skillsAdded,
    skillsUpdated,
    skillsUnchanged,
    harnessesToAdd,
    hooksToUpdate,
    hooksToRefresh,
    vscodeExtChanges,
    contextCoachChanged,
    hasChanges,
  };
}

export function formatReleaseNotesText(notes, { maxCommitLines = 15 } = {}) {
  const lines = [];
  if (notes.entries && notes.entries.length > 0) {
    for (const sec of notes.entries) {
      const datePart = sec.date ? ` (${sec.date})` : "";
      lines.push(`  [${sec.heading}]${datePart}`);
      for (const cat of sec.categories) {
        lines.push(`    ${cat.name}:`);
        for (const item of cat.items) {
          lines.push(`      - ${item}`);
        }
      }
    }
    return lines.join("\n");
  }
  if (notes.commits && notes.commits.length > 0) {
    const shown = notes.commits.slice(0, maxCommitLines);
    for (const c of shown) {
      lines.push(`  - ${c.sha} ${c.subject}`);
    }
    if (notes.commits.length > shown.length) {
      lines.push(`  ... and ${notes.commits.length - shown.length} more commit(s) (see CHANGELOG.md)`);
    }
    return lines.join("\n");
  }
  return "";
}

export function formatLocalDiffLines(diff) {
  const lines = [];
  if (diff.skillsAdded.length > 0) {
    lines.push(`  + Skills to add (${diff.skillsAdded.length}): ${diff.skillsAdded.join(", ")}`);
  }
  if (diff.skillsUpdated.length > 0) {
    lines.push(`  ~ Skills to update (${diff.skillsUpdated.length}): ${diff.skillsUpdated.join(", ")}`);
  }
  if (diff.harnessesToAdd.length > 0) {
    lines.push(`  + Harnesses to configure: ${diff.harnessesToAdd.join(", ")}`);
  }
  if (diff.hooksToUpdate.length > 0) {
    lines.push(`  + Hooks to install/update: ${diff.hooksToUpdate.join(", ")}`);
  }
  if (diff.hooksToRefresh.length > 0) {
    lines.push(`  ~ Hooks to refresh: ${diff.hooksToRefresh.join(", ")}`);
  }
  for (const ext of diff.vscodeExtChanges) {
    const sym = ext.status === "add" ? "+" : "~";
    const verb = ext.status === "add" ? "install" : "update";
    lines.push(`  ${sym} ${ext.editor} wake extension: ${verb}`);
  }
  return lines;
}

function buildInitPassThroughArgs(flags) {
  const args = [];
  if (typeof flags.only === "string" && flags.only.trim()) {
    args.push("--only", flags.only.trim());
  }
  for (const boolFlag of ["no-hooks", "no-skill", "no-bin", "no-vscode-ext", "no-statusline", "force-statusline"]) {
    if (flags[boolFlag]) args.push(`--${boolFlag}`);
  }
  return args;
}

export function formatVersionBanner({ pkgRoot = DEFAULT_PKG_ROOT } = {}) {
  const version = readPackageVersion(pkgRoot);
  const git = getGitInfo(pkgRoot);
  if (git.isGitRepo && git.shortSha) {
    const dirtySuffix = git.dirty ? ", dirty" : "";
    const branchPart = git.branch ? ` on ${git.branch}` : "";
    return `x-harness v${version} (${git.shortSha}${branchPart}${dirtySuffix})`;
  }
  return `x-harness v${version}`;
}

/**
 * Inspect the configured upstream ref without mutating `pkgRoot`'s `.git` metadata
 * (no FETCH_HEAD writes, no remote-tracking ref updates, no writes to `.git/objects`).
 * Uses `git ls-remote` first; only if remote commits are absent locally does it fetch
 * into an isolated temporary bare git directory backed read-only by `pkgRoot`'s objects.
 */
function inspectRemoteReadOnly(pkgRoot, git) {
  const remoteRef = git.upstreamRef || `refs/heads/${git.upstreamBranch}`;
  const lsRes = runGit(pkgRoot, ["ls-remote", git.remote, remoteRef], { timeout: 30000 });
  if (!lsRes.ok) {
    const detail = lsRes.stderr || lsRes.error?.message || "git ls-remote failed";
    return { ok: false, error: "fetch_failed", message: `Failed to fetch updates from '${git.remote}': ${detail}` };
  }

  let remoteSha = null;
  for (const line of lsRes.stdout.split("\n")) {
    const [sha, refName] = line.trim().split(/\s+/);
    if (sha && refName === remoteRef) {
      remoteSha = sha;
      break;
    }
  }
  if (!remoteSha) {
    return {
      ok: false,
      error: "upstream_missing",
      message: `Upstream ref '${git.upstream}' was not found on remote '${git.remote}'. Run 'git -C ${pkgRoot} branch --set-upstream-to=origin/main' or check your branch.`,
    };
  }

  // Fast path 1: already at the remote commit
  if (remoteSha === git.headSha) {
    return {
      ok: true,
      upstreamSha: remoteSha,
      upstreamShortSha: git.shortSha || remoteSha.slice(0, 7),
      ahead: 0,
      behind: 0,
      targetRef: remoteSha,
      gitDir: null,
      cleanup: () => {},
    };
  }

  // Fast path 2: remote commit is already present locally (e.g. local is ahead or already fetched)
  if (runGit(pkgRoot, ["cat-file", "-e", `${remoteSha}^{commit}`]).ok) {
    const countsRes = runGit(pkgRoot, ["rev-list", "--left-right", "--count", `HEAD...${remoteSha}`]);
    const shortRes = runGit(pkgRoot, ["rev-parse", "--short", remoteSha]);
    let ahead = 0;
    let behind = 0;
    if (countsRes.ok && countsRes.stdout) {
      const parts = countsRes.stdout.split(/\s+/);
      ahead = Number.parseInt(parts[0], 10) || 0;
      behind = Number.parseInt(parts[1], 10) || 0;
    }
    return {
      ok: true,
      upstreamSha: remoteSha,
      upstreamShortSha: (shortRes.ok && shortRes.stdout) || remoteSha.slice(0, 7),
      ahead,
      behind,
      targetRef: remoteSha,
      gitDir: null,
      cleanup: () => {},
    };
  }

  // Slow path: remote has unseen commits; fetch into a temporary bare git dir backed by alternates
  const commonDirRes = runGit(pkgRoot, ["rev-parse", "--git-common-dir"]);
  const remoteUrlRes = runGit(pkgRoot, ["remote", "get-url", git.remote]);
  if (!commonDirRes.ok || !commonDirRes.stdout || !remoteUrlRes.ok || !remoteUrlRes.stdout) {
    return {
      ok: false,
      error: "fetch_failed",
      message: `Failed to resolve git metadata for '${git.remote}' in ${pkgRoot}.`,
    };
  }

  const gitCommonDir = resolve(pkgRoot, commonDirRes.stdout);
  let remoteUrl = remoteUrlRes.stdout;
  if (
    !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(remoteUrl) &&
    !/^[^/]+:/.test(remoteUrl) &&
    existsSync(resolve(pkgRoot, remoteUrl))
  ) {
    remoteUrl = resolve(pkgRoot, remoteUrl);
  }

  // Forward any repo-local transport/auth config to the isolated fetch
  const localCfgArgs = [];
  const localCfgRes = runGit(
    pkgRoot,
    ["config", "--local", "--null", "--get-regexp", "^(core\\.sshCommand|http\\.|credential\\.|url\\.)"],
    { trimStdout: false },
  );
  if (localCfgRes.ok && localCfgRes.stdout) {
    for (const entry of localCfgRes.stdout.split("\0")) {
      if (!entry) continue;
      const nl = entry.indexOf("\n");
      if (nl > 0) localCfgArgs.push("-c", `${entry.slice(0, nl)}=${entry.slice(nl + 1)}`);
    }
  }

  const objFmtRes = runGit(pkgRoot, ["rev-parse", "--show-object-format"]);
  const checkGitDir = mkdtempSync(join(tmpdir(), "x-harness-check-"));
  const cleanup = () => {
    try {
      rmSync(checkGitDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  };

  try {
    const initArgs = ["init", "--bare", "--quiet"];
    if (objFmtRes.ok && objFmtRes.stdout && objFmtRes.stdout !== "sha1") {
      initArgs.push(`--object-format=${objFmtRes.stdout}`);
    }
    initArgs.push(checkGitDir);
    const initRes = runGit(pkgRoot, initArgs);
    if (!initRes.ok) {
      cleanup();
      return {
        ok: false,
        error: "fetch_failed",
        message: `Failed to initialize read-only check workspace: ${initRes.stderr || "git init failed"}`,
      };
    }

    const pkgObjectsDir = join(gitCommonDir, "objects");
    const altDir = join(checkGitDir, "objects", "info");
    mkdirSync(altDir, { recursive: true });
    const needsQuote = /^[#"]/.test(pkgObjectsDir) || /[\r\n\\]/.test(pkgObjectsDir);
    const altLine = needsQuote
      ? `"${pkgObjectsDir.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r/g, "\\r").replace(/\n/g, "\\n")}"`
      : pkgObjectsDir;
    writeFileSync(join(altDir, "alternates"), `${altLine}\n`, "utf8");

    const shallowSrc = join(gitCommonDir, "shallow");
    if (existsSync(shallowSrc)) {
      copyFileSync(shallowSrc, join(checkGitDir, "shallow"));
    }

    if (git.headSha) {
      const localHeadRef = join(checkGitDir, "refs", "heads", "local-head");
      mkdirSync(dirname(localHeadRef), { recursive: true });
      writeFileSync(localHeadRef, `${git.headSha}\n`, "utf8");
    }

    const checkTargetRef = "refs/remotes/check/target";
    const fetchRes = runGit(
      pkgRoot,
      [...localCfgArgs, "fetch", "--no-tags", "--quiet", remoteUrl, `${remoteRef}:${checkTargetRef}`],
      { timeout: 30000, gitDir: checkGitDir },
    );
    if (!fetchRes.ok) {
      cleanup();
      const detail = fetchRes.stderr || fetchRes.error?.message || "git fetch failed";
      return { ok: false, error: "fetch_failed", message: `Failed to fetch updates from '${git.remote}': ${detail}` };
    }

    const shaRes = runGit(pkgRoot, ["rev-parse", checkTargetRef], { gitDir: checkGitDir });
    const shortRes = runGit(pkgRoot, ["rev-parse", "--short", checkTargetRef], { gitDir: checkGitDir });
    const countsRes = runGit(pkgRoot, ["rev-list", "--left-right", "--count", `${git.headSha}...${checkTargetRef}`], {
      gitDir: checkGitDir,
    });
    let ahead = 0;
    let behind = 0;
    if (countsRes.ok && countsRes.stdout) {
      const parts = countsRes.stdout.split(/\s+/);
      ahead = Number.parseInt(parts[0], 10) || 0;
      behind = Number.parseInt(parts[1], 10) || 0;
    }

    return {
      ok: true,
      upstreamSha: (shaRes.ok && shaRes.stdout) || remoteSha,
      upstreamShortSha: (shortRes.ok && shortRes.stdout) || remoteSha.slice(0, 7),
      ahead,
      behind,
      targetRef: checkTargetRef,
      gitDir: checkGitDir,
      cleanup,
    };
  } catch (e) {
    cleanup();
    return {
      ok: false,
      error: "fetch_failed",
      message: `Failed to inspect updates from '${git.remote}': ${e?.message || String(e)}`,
    };
  }
}

export async function runUpdateFlow(
  flags,
  {
    pkgRoot = DEFAULT_PKG_ROOT,
    home = homedir(),
    dataDir = resolveDataDir(),
    harnessSpecs = null,
    log = (msg) => console.log(msg),
    err = (msg) => console.error(msg),
  } = {},
) {
  const checkOnly = Boolean(flags.check || flags["dry-run"]);
  const skipPull = Boolean(flags["no-pull"]);
  const skipInit = Boolean(flags["no-init"]);
  const asJson = Boolean(flags.json);

  const currentVersion = readPackageVersion(pkgRoot);
  const git = getGitInfo(pkgRoot);
  const installState = readInstallState({ dataDir });

  let behind = 0;
  let ahead = 0;
  let targetSha = git.headSha || null;
  let targetShortSha = git.shortSha || null;
  let targetRef = "HEAD";
  let targetVersion = currentVersion;
  let inspectGitDir = null;
  let cleanupInspectGitDir = () => {};

  try {
    if (!skipPull) {
      if (!git.isGitRepo) {
        const message = `Cannot pull updates: ${pkgRoot} is not a git checkout. Re-install from https://github.com/dupe-com/x-harness or run 'x-harness update --no-pull' to refresh local configs.`;
        if (asJson) log(JSON.stringify({ ok: false, error: "not_a_git_repo", message }, null, 2));
        else err(message);
        return { exitCode: 1 };
      }
      if (git.detached) {
        const message = `Cannot update while on a detached HEAD (${git.shortSha}). Run 'git -C ${pkgRoot} checkout main' first, or pass --no-pull.`;
        if (asJson) log(JSON.stringify({ ok: false, error: "detached_head", message }, null, 2));
        else err(message);
        return { exitCode: 1 };
      }
      if (!git.remote || !git.upstream) {
        const message = `No git remote/upstream configured for branch '${git.branch}' in ${pkgRoot}. Configure an upstream or run 'x-harness update --no-pull'.`;
        if (asJson) log(JSON.stringify({ ok: false, error: "no_upstream", message }, null, 2));
        else err(message);
        return { exitCode: 1 };
      }

      if (checkOnly) {
        const remoteInfo = inspectRemoteReadOnly(pkgRoot, git);
        if (!remoteInfo.ok) {
          if (asJson) log(JSON.stringify({ ok: false, error: remoteInfo.error, message: remoteInfo.message }, null, 2));
          else err(remoteInfo.message);
          return { exitCode: 1 };
        }
        inspectGitDir = remoteInfo.gitDir;
        cleanupInspectGitDir = remoteInfo.cleanup;
        ahead = remoteInfo.ahead;
        behind = remoteInfo.behind;

        if (ahead > 0 && behind > 0) {
          const message = `Your local branch '${git.branch}' has diverged from '${git.upstream}' (${ahead} ahead, ${behind} behind). Resolve manually:\n  cd ${pkgRoot} && git pull --rebase && x-harness init`;
          if (asJson) {
            log(JSON.stringify({ ok: false, error: "diverged", ahead, behind, message }, null, 2));
          } else {
            err(message);
          }
          return { exitCode: 1 };
        }

        if (behind > 0) {
          targetRef = remoteInfo.targetRef;
          targetSha = remoteInfo.upstreamSha;
          targetShortSha = remoteInfo.upstreamShortSha;
          targetVersion = readVersionAtRef(pkgRoot, targetRef, { gitDir: inspectGitDir }) || currentVersion;
        }
      } else {
        const fetchRes = runGit(pkgRoot, ["fetch", git.remote], { timeout: 30000 });
        if (!fetchRes.ok) {
          const detail = fetchRes.stderr || fetchRes.error?.message || "git fetch failed";
          const message = `Failed to fetch updates from '${git.remote}': ${detail}`;
          if (asJson) log(JSON.stringify({ ok: false, error: "fetch_failed", message }, null, 2));
          else err(message);
          return { exitCode: 1 };
        }

        const upstreamShaRes = runGit(pkgRoot, ["rev-parse", git.upstream]);
        const upstreamShortRes = runGit(pkgRoot, ["rev-parse", "--short", git.upstream]);
        if (!upstreamShaRes.ok || !upstreamShaRes.stdout) {
          const message = `Upstream ref '${git.upstream}' was not found after fetch. Run 'git -C ${pkgRoot} branch --set-upstream-to=origin/main' or check your branch.`;
          if (asJson) log(JSON.stringify({ ok: false, error: "upstream_missing", message }, null, 2));
          else err(message);
          return { exitCode: 1 };
        }

        const countsRes = runGit(pkgRoot, ["rev-list", "--left-right", "--count", `HEAD...${git.upstream}`]);
        if (countsRes.ok && countsRes.stdout) {
          const parts = countsRes.stdout.split(/\s+/);
          ahead = Number.parseInt(parts[0], 10) || 0;
          behind = Number.parseInt(parts[1], 10) || 0;
        }

        if (ahead > 0 && behind > 0) {
          const message = `Your local branch '${git.branch}' has diverged from '${git.upstream}' (${ahead} ahead, ${behind} behind). Resolve manually:\n  cd ${pkgRoot} && git pull --rebase && x-harness init`;
          if (asJson) {
            log(JSON.stringify({ ok: false, error: "diverged", ahead, behind, message }, null, 2));
          } else {
            err(message);
          }
          return { exitCode: 1 };
        }

        if (behind > 0) {
          targetRef = git.upstream;
          targetSha = upstreamShaRes.stdout;
          targetShortSha = upstreamShortRes.stdout || targetSha.slice(0, 7);
          targetVersion = readVersionAtRef(pkgRoot, targetRef) || currentVersion;
        }
      }
    }

    // Determine the comparison baseline:
    // - If pulling new commits: compare HEAD -> upstream
    // - If already pulled (or --no-pull): compare last initialized commit (if ancestor of HEAD) -> HEAD
    let fromSha = git.headSha || null;
    let fromShortSha = git.shortSha || null;
    let fromVersion = currentVersion;
    let syncedFromPriorInit = false;

    if (behind === 0 && git.isGitRepo && installState?.commit && installState.commit !== git.headSha) {
      const ancestorCheck = runGit(pkgRoot, ["merge-base", "--is-ancestor", installState.commit, "HEAD"]);
      if (ancestorCheck.ok) {
        fromSha = installState.commit;
        fromShortSha = installState.short_commit || installState.commit.slice(0, 7);
        fromVersion = installState.version || readVersionAtRef(pkgRoot, installState.commit) || currentVersion;
        syncedFromPriorInit = true;
      }
    }

    const diffGitDir = behind > 0 ? inspectGitDir : null;
    const commits =
      git.isGitRepo && fromSha && targetSha && fromSha !== targetSha
        ? getCommitsBetween(pkgRoot, fromSha, targetRef, { gitDir: diffGitDir })
        : [];
    const changedFiles =
      git.isGitRepo && fromSha && targetSha && fromSha !== targetSha
        ? getChangedFilesBetween(pkgRoot, fromSha, targetRef, { gitDir: diffGitDir })
        : [];

    const beforeChangelog =
      git.isGitRepo && fromSha ? readFileAtRef(pkgRoot, fromSha, "CHANGELOG.md", { gitDir: diffGitDir }) : null;
    const afterChangelog =
      git.isGitRepo && targetRef !== "HEAD"
        ? readFileAtRef(pkgRoot, targetRef, "CHANGELOG.md", { gitDir: diffGitDir })
        : existsSync(join(pkgRoot, "CHANGELOG.md"))
          ? readFileSync(join(pkgRoot, "CHANGELOG.md"), "utf8")
          : null;

    const releaseNotes =
      fromSha && targetSha && fromSha !== targetSha
        ? extractReleaseNotes({ beforeChangelog, afterChangelog, beforeVersion: fromVersion, commits })
        : { source: "none", entries: [], commits: [] };

    const selectedHarnesses =
      typeof flags.only === "string"
        ? flags.only
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean)
        : null;

    const localDiff = inspectLocalDiff({
      pkgRoot,
      toRef: git.isGitRepo && behind > 0 ? targetRef : null,
      gitDir: diffGitDir,
      home,
      harnessSpecs,
      selectedHarnesses,
      changedFiles,
      flags,
    });

    const needsPull = !skipPull && behind > 0;
    const needsInit = !skipInit && (needsPull || localDiff.hasChanges || syncedFromPriorInit || skipPull);
    const upToDate = !needsPull && !localDiff.hasChanges && !syncedFromPriorInit && !skipPull;

    const summaryPayload = {
      ok: true,
      check_only: checkOnly,
      up_to_date: upToDate,
      repo_path: pkgRoot,
      current: { version: fromVersion, commit: fromSha, short_commit: fromShortSha },
      latest: { version: targetVersion, commit: targetSha, short_commit: targetShortSha },
      git: { branch: git.branch || null, upstream: git.upstream || null, ahead, behind, dirty: Boolean(git.dirty) },
      commit_count: commits.length,
      release_notes: releaseNotes,
      local_changes: localDiff,
      pulled: false,
      initialized: false,
    };

    if (upToDate) {
      if (asJson) {
        log(JSON.stringify(summaryPayload, null, 2));
      } else {
        const aheadNote = ahead > 0 ? ` (${ahead} local commit${ahead === 1 ? "" : "s"} ahead of ${git.upstream})` : "";
        log(`x-harness is already up to date (v${currentVersion}, ${git.shortSha || "local"})${aheadNote}.`);
        log(`Run 'x-harness update --no-pull' to re-sync hooks and skills anyway.`);
      }
      return { exitCode: 0, summary: summaryPayload };
    }

    // Dirty check before applying a pull (we still allow --check on a dirty tree so users can preview!)
    if (!checkOnly && needsPull && git.dirty) {
      const message = [
        `Cannot pull updates: uncommitted changes in ${pkgRoot}:`,
        ...git.dirtyFiles.slice(0, 10).map((f) => `  ${f}`),
        `Commit or stash your changes first, or run 'x-harness update --check' to preview.`,
      ].join("\n");
      if (asJson) {
        log(JSON.stringify({ ok: false, error: "dirty_worktree", dirty_files: git.dirtyFiles, message }, null, 2));
      } else {
        err(message);
      }
      return { exitCode: 1 };
    }

    if (!asJson) {
      const title = checkOnly ? "x-harness update (check only)" : "x-harness update";
      log(title);
      log(`  Repo:    ${pkgRoot}`);
      const curLabel = `v${fromVersion}${fromShortSha ? ` (${fromShortSha})` : ""}`;
      const latestLabel = `v${targetVersion}${targetShortSha ? ` (${targetShortSha})` : ""}`;
      if (needsPull) {
        log(`  Current: ${curLabel}`);
        log(`  Latest:  ${latestLabel} — ${behind} commit${behind === 1 ? "" : "s"} behind ${git.upstream}`);
      } else if (syncedFromPriorInit) {
        log(`  Last initialized: ${curLabel}`);
        log(`  Current checkout: ${latestLabel} — syncing local harness setup`);
      } else {
        log(`  Version: ${latestLabel} (refreshing local harness setup)`);
      }

      const notesText = formatReleaseNotesText(releaseNotes);
      if (notesText) {
        log("\nWhat's new:");
        log(notesText);
      }

      const localLines = formatLocalDiffLines(localDiff);
      if (localLines.length > 0 && !skipInit) {
        log("\nLocal changes:");
        for (const line of localLines) log(line);
      }
    }

    if (checkOnly) {
      if (asJson) {
        log(JSON.stringify(summaryPayload, null, 2));
      } else {
        log("\nNo changes were made (--check). Run 'x-harness update' to apply.");
      }
      return { exitCode: 0, summary: summaryPayload };
    }

    if (needsPull) {
      if (!asJson) log(`\nPulling ${git.upstream} (fast-forward)...`);
      const mergeRes = runGit(pkgRoot, ["merge", "--ff-only", targetSha]);
      if (!mergeRes.ok) {
        const detail = mergeRes.stderr || mergeRes.stdout || "git merge --ff-only failed";
        const message = `Failed to fast-forward ${pkgRoot}: ${detail}`;
        if (asJson) log(JSON.stringify({ ok: false, error: "ff_failed", message }, null, 2));
        else err(message);
        return { exitCode: 1 };
      }
      summaryPayload.pulled = true;
    }

    if (needsInit) {
      const binPath = resolve(pkgRoot, "bin", "x-harness.mjs");
      const initArgs = [binPath, "init", ...buildInitPassThroughArgs(flags)];
      if (!asJson) log("\nRefreshing hooks, skills, and MCP configs (x-harness init)...");
      const initRes = spawnSync(process.execPath, initArgs, {
        cwd: pkgRoot,
        stdio: asJson ? "pipe" : "inherit",
        env: { ...process.env, HOME: home, X_HARNESS_DIR: dataDir },
      });
      if (initRes.status !== 0 || initRes.error) {
        const detail = initRes.stderr?.toString() || initRes.error?.message || `exit ${initRes.status}`;
        const message = `x-harness init failed after update: ${detail}`;
        if (asJson) log(JSON.stringify({ ok: false, error: "init_failed", message }, null, 2));
        else err(message);
        return { exitCode: 1 };
      }
      summaryPayload.initialized = true;
      // Ensure install state is recorded even if an older checkout's init didn't write it.
      writeInstallState({ dataDir, pkgRoot });
    }

    if (asJson) {
      log(JSON.stringify(summaryPayload, null, 2));
    } else {
      log(`\nUpdated x-harness to v${targetVersion}${targetShortSha ? ` (${targetShortSha})` : ""}.`);
      if (localDiff.vscodeExtChanges.length > 0 && !skipInit) {
        const editors = localDiff.vscodeExtChanges.map((e) => e.editor).join(" / ");
        log(`Note: Reload your ${editors} window to activate the updated wake extension.`);
      }
      if (localDiff.contextCoachChanged) {
        log(`Note: The optional Claude Code 'context-coach' mod changed. If installed, update it with:`);
        log(`  claude plugin update context-coach@x-harness`);
      }
      log(`See full release notes: ${join(pkgRoot, "CHANGELOG.md")}`);
    }

    return { exitCode: 0, summary: summaryPayload };
  } finally {
    cleanupInspectGitDir();
  }
}
