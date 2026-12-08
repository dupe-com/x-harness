/**
 * One-off migration: bare workstream names (`frag`) become `<project>/<ws>` keys
 * (`dupe-com/frag`) in every table that stores one.
 *
 * - The project comes from the workstreams row's stored repo_root (via `work where`, else the
 *   folder rules, else the root folder's name).
 * - Agent rows follow their workstream's row, so a builder that joined a workstream from
 *   another project's folder stays with its coordinator. Agents whose bare name has no
 *   workstreams row use their own worktree_root.
 * - Board items, answers, orchestrator rows, PR watch rows and `ws_live:` meta keys follow the
 *   workstreams row (or, without one, the agents' key when they all agree).
 * - Only values without a `/` are touched, so a second run changes nothing. A workstreams row
 *   whose target key already has a row is a conflict: that name is left alone everywhere and
 *   listed. Board items that would collide with existing ones are left alone and listed.
 * - Everything runs in one transaction. `dryRun` plans and changes nothing.
 */

import { projectForRoot } from "./workstream.mjs";

const CHILD_TABLES = [
  "board_events",
  "workstream_items",
  "human_answers",
  "orch_actions",
  "orch_offers",
  "pr_watch_state",
];

export { projectForRoot };


/** Roots the plan will ask about, so their (slow) project lookups can run before the write lock. */
export function rootsToResolve(db) {
  return [
    ...db.all("SELECT DISTINCT repo_root AS r FROM workstreams WHERE name NOT LIKE '%/%'").map((x) => x.r),
    ...db
      .all("SELECT DISTINCT COALESCE(worktree_root, cwd) AS r FROM agents WHERE workstream IS NOT NULL AND workstream NOT LIKE '%/%'")
      .map((x) => x.r),
  ].filter(Boolean);
}
const isBare = (ws) => typeof ws === "string" && ws.length > 0 && !ws.includes("/");

export function planWorkstreamKeyMigration(db, { projectFor = projectForRoot } = {}) {
  const memo = new Map();
  const project = (root) => {
    const k = String(root || "");
    if (!memo.has(k)) memo.set(k, root ? projectFor(root) : null);
    return memo.get(k);
  };

  // Only the workstreams name and board items' (workstream, section, id) are unique: a rename
  // onto an existing key is safe everywhere else (agents, events, answers just merge).
  const allNames = new Set(db.all("SELECT name FROM workstreams").map((r) => r.name));
  const itemNames = new Set(db.all("SELECT DISTINCT workstream FROM workstream_items").map((r) => r.workstream));
  const mapping = new Map(); // bare -> key, from the workstreams table
  const workstreams = [];
  const skipped = [];
  const conflicts = [];

  for (const row of db.all("SELECT name, repo_root FROM workstreams ORDER BY name")) {
    if (!isBare(row.name)) continue;
    const p = project(row.repo_root);
    if (!p) {
      skipped.push({ table: "workstreams", old: row.name, reason: `no project for repo_root ${row.repo_root}` });
      continue;
    }
    const key = `${p}/${row.name}`;
    if (allNames.has(key)) {
      conflicts.push({ old: row.name, new: key, reason: "target key already exists" });
      continue;
    }
    mapping.set(row.name, key);
    workstreams.push({ old: row.name, new: key, repo_root: row.repo_root });
  }
  const blocked = new Set(conflicts.map((c) => c.old));
  for (const s of skipped) blocked.add(s.old);

  // Agents: follow the workstreams row; else their own root.
  const agents = [];
  const agentKeysByBare = new Map();
  for (const a of db.all(
    "SELECT id, name, workstream, worktree_root, cwd FROM agents WHERE workstream IS NOT NULL ORDER BY name"
  )) {
    if (!isBare(a.workstream)) continue;
    let key = null;
    let source = "workstreams";
    if (mapping.has(a.workstream)) {
      key = mapping.get(a.workstream);
    } else if (!blocked.has(a.workstream)) {
      const p = project(a.worktree_root || a.cwd);
      key = p ? `${p}/${a.workstream}` : null;
      source = "agent root";
    }
    if (!key) {
      skipped.push({
        table: "agents",
        old: a.workstream,
        agent: a.name,
        reason: blocked.has(a.workstream) ? "workstream skipped or in conflict" : "no project for agent root",
      });
      continue;
    }
    agents.push({ id: a.id, agent: a.name, old: a.workstream, new: key, source });
    if (!agentKeysByBare.has(a.workstream)) agentKeysByBare.set(a.workstream, new Set());
    agentKeysByBare.get(a.workstream).add(key);
  }

  const childKey = (bare) => {
    if (mapping.has(bare)) return mapping.get(bare);
    if (blocked.has(bare)) return null;
    const keys = agentKeysByBare.get(bare);
    return keys && keys.size === 1 ? [...keys][0] : null;
  };

  const children = [];
  for (const table of CHILD_TABLES) {
    for (const r of db.all(`SELECT workstream, COUNT(*) AS c FROM ${table} GROUP BY workstream ORDER BY workstream`)) {
      if (!isBare(r.workstream)) continue;
      const key = childKey(r.workstream);
      if (key && table === "workstream_items" && itemNames.has(key)) {
        // (workstream, section, id) is the primary key: items that would collide stay behind.
        const clash = Number(
          db.get(
            `SELECT COUNT(*) AS c FROM workstream_items a JOIN workstream_items b
               ON a.section = b.section AND a.id = b.id
             WHERE a.workstream = ? AND b.workstream = ?`,
            r.workstream,
            key
          ).c
        );
        if (clash > 0) {
          skipped.push({ table, old: r.workstream, rows: clash, reason: `${clash} item(s) already on ${key} with the same id; the rest move` });
        }
        if (clash < Number(r.c)) children.push({ table, old: r.workstream, new: key, rows: Number(r.c) - clash, orIgnore: true });
        continue;
      }
      if (!key) {
        skipped.push({ table, old: r.workstream, rows: Number(r.c), reason: "no single key for this name" });
        continue;
      }
      children.push({ table, old: r.workstream, new: key, rows: Number(r.c) });
    }
  }

  // orch_offers.offer_key embeds the name: `<kind>:<ws>:<rest>`, or `capped:lane:<ws>:<rest>`.
  const offerKeys = [];
  const existingOfferKeys = new Set(db.all("SELECT offer_key FROM orch_offers").map((r) => r.offer_key));
  for (const o of db.all("SELECT offer_key, workstream FROM orch_offers")) {
    const ws = o.workstream;
    const key = isBare(ws) ? childKey(ws) : null;
    if (!key) continue;
    const m = /^((?:capped:)?[a-z_]+):/.exec(o.offer_key);
    if (!m || !o.offer_key.startsWith(`${ws}:`, m[0].length)) continue;
    const next = `${m[0]}${key}:${o.offer_key.slice(m[0].length + ws.length + 1)}`;
    if (existingOfferKeys.has(next)) {
      skipped.push({ table: "orch_offers", old: o.offer_key, reason: `offer_key ${next} already exists` });
      continue;
    }
    offerKeys.push({ old: o.offer_key, new: next });
  }

  // orch_meta `ws_live:<ws>`.
  const metaKeys = [];
  const existingMeta = new Set(db.all("SELECT key FROM orch_meta").map((r) => r.key));
  for (const m of db.all("SELECT key FROM orch_meta WHERE key LIKE 'ws_live:%'")) {
    const ws = m.key.slice("ws_live:".length);
    if (!isBare(ws)) continue;
    const key = childKey(ws);
    if (!key) continue;
    const next = `ws_live:${key}`;
    if (existingMeta.has(next)) {
      skipped.push({ table: "orch_meta", old: m.key, reason: `${next} already exists` });
      continue;
    }
    metaKeys.push({ old: m.key, new: next });
  }

  const total =
    workstreams.length + agents.length + children.length + offerKeys.length + metaKeys.length;
  return { workstreams, agents, children, offerKeys, metaKeys, skipped, conflicts, total };
}

function applyPlan(db, plan) {
  let rows = 0;
  {
    for (const w of plan.workstreams) {
      rows += db.run("UPDATE workstreams SET name = ? WHERE name = ?", w.new, w.old).changes;
    }
    for (const a of plan.agents) {
      rows += db.run("UPDATE agents SET workstream = ? WHERE id = ? AND workstream = ?", a.new, a.id, a.old).changes;
    }
    for (const c of plan.children) {
      const verb = c.orIgnore ? "UPDATE OR IGNORE" : "UPDATE";
      rows += db.run(`${verb} ${c.table} SET workstream = ? WHERE workstream = ?`, c.new, c.old).changes;
    }
    for (const o of plan.offerKeys) {
      rows += db.run("UPDATE orch_offers SET offer_key = ? WHERE offer_key = ?", o.new, o.old).changes;
    }
    for (const m of plan.metaKeys) {
      rows += db.run("UPDATE orch_meta SET key = ? WHERE key = ?", m.new, m.old).changes;
    }
  }
  return rows;
}

export function migrateWorkstreamKeys(db, { dryRun = false, projectFor = projectForRoot } = {}) {
  // Project lookups can spawn `work`/git: do them before taking the write lock.
  const memo = new Map();
  for (const root of rootsToResolve(db)) memo.set(root, projectFor(root));
  const cached = (root) => (memo.has(root) ? memo.get(root) : projectFor(root));
  if (dryRun) {
    return { dry_run: true, ...planWorkstreamKeyMigration(db, { projectFor: cached }), rows_changed: 0 };
  }
  // Plan and apply under one write lock, so rows written meanwhile are not left behind.
  let plan;
  let changed = 0;
  db.transaction(() => {
    plan = planWorkstreamKeyMigration(db, { projectFor: cached });
    if (plan.total > 0) changed = applyPlan(db, plan);
  });
  return { dry_run: false, ...plan, rows_changed: changed };
}

export function formatMigrationReport(res) {
  const lines = [];
  lines.push(res.dry_run ? "Dry run: nothing was changed." : `Migrated: ${res.rows_changed} rows changed.`);
  if (res.total === 0 && !res.skipped.length && !res.conflicts.length) {
    lines.push("Nothing to migrate: every workstream already has a <project>/<ws> key.");
    return lines.join("\n");
  }
  if (res.workstreams.length) {
    lines.push("", "Workstreams (old -> new):");
    for (const w of res.workstreams) lines.push(`  ${w.old} -> ${w.new}    (repo_root ${w.repo_root})`);
  }
  if (res.agents.length) {
    lines.push("", "Agents (old -> new):");
    for (const a of res.agents) lines.push(`  ${a.agent}: ${a.old} -> ${a.new}${a.source === "agent root" ? "    (from its own root)" : ""}`);
  }
  if (res.children.length) {
    lines.push("", "Other tables (old -> new, rows):");
    for (const c of res.children) lines.push(`  ${c.table}: ${c.old} -> ${c.new} (${c.rows})`);
  }
  if (res.offerKeys.length || res.metaKeys.length) {
    lines.push("", "Orchestrator keys (old -> new):");
    for (const o of res.offerKeys) lines.push(`  orch_offers: ${o.old} -> ${o.new}`);
    for (const m of res.metaKeys) lines.push(`  orch_meta: ${m.old} -> ${m.new}`);
  }
  if (res.conflicts.length) {
    lines.push("", "Conflicts (left as is):");
    for (const c of res.conflicts) lines.push(`  ${c.old} -> ${c.new}: ${c.reason}`);
  }
  if (res.skipped.length) {
    lines.push("", "Skipped (left as is):");
    for (const s of res.skipped) {
      lines.push(`  ${s.table}: ${s.old}${s.agent ? ` (agent ${s.agent})` : ""}${s.rows ? ` (${s.rows} rows)` : ""}: ${s.reason}`);
    }
  }
  return lines.join("\n");
}
