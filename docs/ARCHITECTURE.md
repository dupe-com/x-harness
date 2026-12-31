# Cross-Harness Multi-Agent Architecture (v1 Design)

This document maps how to evolve `agent-inbox` from a cross-harness MCP message broker into a **layered, harness-agnostic multi-agent runtime** that generalizes the battle-tested **Orchestrator → Coordinator → Builder** workflow originally built for Claude Code in `dupe-com`.

The guiding rule: **all state, coordination logic, and decision gates live in zero-dependency Node/Bun + SQLite WAL (`src/`), while every harness integration (Antigravity, Claude Code, Codex, OpenCode, Cursor) is a paper-thin adapter.**

---

## 1. Layered Architecture

Keeping the system strictly layered means anyone who only wants cross-harness DMs/hooks pays zero complexity for coordination or orchestration, while teams running multi-workstream fleets get a single atomic source of truth.

```
┌──────────────────────────────────────────────────────────────────────────┐
│ Layer 4: Thin Harness Adapters & Views                                   │
│  - Claude Code plugin (optional TUI side panel, slash shortcuts)         │
│  - Antigravity hooks (`~/.gemini/config/hooks.json`), skills from        │
│    `~/.agents/skills` (agy reads it directly)                            │
│  - Codex / OpenCode / Cursor MCP + hooks + skills                        │
│  - Terminal / tmux views (`agent-inbox status`, `agent-inbox triage`)    │
├──────────────────────────────────────────────────────────────────────────┤
│ Layer 3: Orchestrator (Multi-Workstream Oversight)                       │
│  - Deterministic zero-token gate (`src/orch-gate.mjs`)                   │
│  - Rate limits (3 lanes/workstream, 10 new lanes/day, 1 restart/day)     │
│  - Cross-workstream rollup (`digest.md` / `orch_digest`)                 │
│  - Safety-net alerts & dead-coordinator restart                          │
├──────────────────────────────────────────────────────────────────────────┤
│ Layer 2: Coordinator & Workstreams (Single-Workstream Management)        │
│  - Workstream auto-grouping (`<ws>-<task>` + deterministic FNV-1a emoji) │
│  - Structured status (`waiting`, `broken`, `in_flight`, `queued`, `done`)│
│  - Builder status reports (`stuck`, `needs_input`, `done` + PR URL)      │
│  - Who-owes-whom & nudge detection computed from message threads         │
│  - Append-only board events + optional markdown mirrors (`status-*.md`)  │
│  - Human triage inbox & atomic answers (`agent-inbox triage`)            │
│  - Optional PR feedback routing (CI failures, reviews, merge conflicts)  │
├──────────────────────────────────────────────────────────────────────────┤
│ Layer 1: Transport & Presence (Shipped in v0.1)                          │
│  - SQLite WAL (`~/.local/share/agent-inbox/inbox.db`), zero daemon       │
│  - Live agent presence, PID liveness & ancestor-PID hook scoping         │
│  - Direct messages, `*` broadcasts, threads, `wait_for_reply_seconds`    │
│  - Lifecycle hooks (`SessionStart`, `PreInvocation`/`UserPromptSubmit`,  │
│    `Stop` with loop guards) & background `watch` auto-wakeup             │
└──────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Feature Porting Map (from `dupe-com` → `agent-inbox`)

Moving coordination state from flat JSON/markdown files into `agent-inbox`'s SQLite WAL database directly eliminates the documented race conditions and parser duplication across `coordinator-mod.md`, `orchestrator.md`, and `scripts/inbox.ts`.

| Existing `dupe-com` Concept | Current Implementation (Claude-only) | Generalized `agent-inbox` Equivalent | Problems Eliminated |
| :--- | :--- | :--- | :--- |
| Session discovery & presence | Scraping `~/.claude*/sessions/*.json` + `CLAUDE_COORD_CONFIG_DIRS` | `agents` table in SQLite + live PID check (already shipped) | Works across all harnesses & multi-account Claude automatically |
| Cross-session messaging | Claude `SendMessage` (`uds:` sockets) | `inbox_send` / `inbox_check` / `watch` / hooks (already shipped) | Claude ↔ Agy ↔ Codex ↔ OpenCode ↔ Cursor messaging |
| Worktree grouping & emoji | `coordinator` mod (`branches/`, `.claude/worktrees/`, FNV-1a emoji) | `src/workstream.mjs` (`git worktree list` + `<ws>-<task>` prefix + FNV-1a emoji) | Works with any repo layout (bare `branches/`, `.worktrees/`, `.claude/worktrees/`) |
| Shared project registry | `~/.claude/coordinator-projects.json` (last-writer-wins races) | `workstreams` table in SQLite WAL | Zero race conditions, zero corrupt/blank JSON files, no 2m republish hack |
| Coordinator status file (`status-<ws>.md`) | Regex-parsed markdown (`ASK_LINE` / `LANE_LINE` copied in 3 places) | `workstream_items` table + optional `renderStatusMarkdown()` mirror | Single schema, zero regex drift, atomic partial updates |
| Who-owes-whom & nudge timer | Parsing `<cross-session-message>` from Claude transcript | Computed SQL query over `messages` + `agents.last_seen_at` | Harness-agnostic, instant, no transcript scraping |
| Builder status reports | `mcp__coordinator__report` (`stuck`, `needs_input`, `done`) | `inbox_report` MCP tool + board event + instant DM to coordinator | Works from Agy/Codex/Claude builders identically |
| Human Triage Inbox | `dupe-com/scripts/inbox.ts` (`answers-*.jsonl` polled every 2m) | `agent-inbox triage` TUI/CLI → writes `human_answers` + wakes coordinator via `agent-inbox` | Sub-second delivery instead of 2-minute JSONL polling |
| Orchestrator 30m check | `orchestrator` mod timer + `gate.ts` + `$.prompt.submit` | `agent-inbox orch check` (pure deterministic `src/orch-gate.mjs`) + `watch` / harness cron | Zero-token quiet checks across any harness; works outside Claude |
| Orchestrator state & digest | `dupe-runs/orchestrator/{state.json,digest.md}` | `orch_state` / `orch_actions` tables + rendered `digest.md` | Transactional limits (3/ws, 10/day, 1 restart/day), no manual JSON recovery |
| Session launchers | `scripts/start.sh`, `start-coord.sh`, `start-orch.sh`, `open-session.sh` | `agent-inbox launch <name> --role <role> --harness <h>` (pluggable adapter) | Can spawn or restart Claude, Agy, or Codex sessions cleanly |
| Coordinator chores | `.claude/skills/{cleanup,summary,auto-merge}` | Portable `skills/{coord-cleanup,coord-summary,coord-merge}/SKILL.md` + `agent-inbox` CLI helpers | Usable from any harness; no `~/.claude/projects/` scraping for summaries |
| Hard safety rules | Coordinator/Orchestrator system prompts | Enforced in code + shared skills (never relay human approvals / `!` commands; denial halts without laundering) | Consistent safety invariants regardless of host model/harness |

---

## 3. Additive SQLite Schema (Backward-Compatible)

All additions use `CREATE TABLE IF NOT EXISTS` and additive `ALTER TABLE` migrations inside `src/db.mjs` so v0.1 sessions continue running without interruption.

### `agents` (additive columns)
- `role TEXT DEFAULT 'solo'` — `'solo' | 'builder' | 'coordinator' | 'orchestrator'`
- `workstream TEXT` — inferred from worktree prefix (e.g. `chat`, `frag`) or explicitly bound
- `worktree_root TEXT` — canonical git common root for scoping
- `state TEXT DEFAULT 'idle'` — `'working' | 'idle' | 'stuck' | 'needs_input' | 'done'`
- `state_note TEXT` — short status summary from latest builder report
- `pr_url TEXT` — associated pull request URL, if any
- `tmux_target TEXT` — optional `session:@win.%pane` captured from `$TMUX` / `tmux display-message`

### `workstreams`
```sql
CREATE TABLE IF NOT EXISTS workstreams (
  name TEXT PRIMARY KEY,              -- e.g. 'frag', 'chat', or 'root:<path>'
  repo_root TEXT NOT NULL,
  pattern TEXT NOT NULL,              -- default '<name>-*'
  emoji TEXT,                         -- deterministic FNV-1a default, overridable
  owner_agent TEXT,                   -- handle of active coordinator (if live)
  board_path TEXT,                    -- optional markdown mirror path
  status_path TEXT,                   -- optional <=40-line markdown status mirror path
  members_json TEXT DEFAULT '[]',     -- explicit +added worktree folders
  dropped_json TEXT DEFAULT '[]',     -- explicit -dropped worktree folders
  updated_at INTEGER NOT NULL
);
```

### `workstream_items` (replaces fragile `status-<ws>.md` parsing)
```sql
CREATE TABLE IF NOT EXISTS workstream_items (
  workstream TEXT NOT NULL,
  id TEXT NOT NULL,                   -- stable slug (ask id, lane folder, queue id)
  section TEXT NOT NULL,              -- 'waiting' | 'broken' | 'in_flight' | 'queued' | 'done'
  text TEXT NOT NULL,                 -- <= 200 chars, single line
  since_at INTEGER NOT NULL,
  progress_at INTEGER,                -- updated only when progressed=true (for stuck detection)
  pushed_at INTEGER,                  -- when human was alerted (for 30m safety-net)
  updated_by TEXT,
  PRIMARY KEY (workstream, section, id)
);
```

### `board_events` (append-only decision & report log)
```sql
CREATE TABLE IF NOT EXISTS board_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workstream TEXT NOT NULL,
  actor TEXT NOT NULL,
  kind TEXT NOT NULL,                 -- 'note' | 'report' | 'decision' | 'routed' | 'answer' | 'handback'
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
```

### `human_answers` (replaces `answers-*.jsonl`)
```sql
CREATE TABLE IF NOT EXISTS human_answers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workstream TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_text_snapshot TEXT NOT NULL,   -- detect if question was reworded before answer landed
  answer TEXT NOT NULL,               -- 'yes' | 'no' | 'done' | 'reply'
  reply_text TEXT,
  created_at INTEGER NOT NULL,
  handled_at INTEGER
);
```

### `orch_actions` & `orch_offers` (Orchestrator audit log & dedup/caps)
```sql
CREATE TABLE IF NOT EXISTS orch_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  day_key TEXT NOT NULL,              -- YYYY-MM-DD in configured TZ (enforces 10 lanes/day cap)
  kind TEXT NOT NULL,                 -- 'lane' | 'nudge' | 'restart' | 'priority' | 'push' | 'denied' | 'capped' | 'note'
  workstream TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orch_offers (
  offer_key TEXT PRIMARY KEY,         -- dedup key (ask id, lane+progress, queued text, ws+day)
  workstream TEXT NOT NULL,
  kind TEXT NOT NULL,
  tries INTEGER NOT NULL DEFAULT 1,
  first_offered_at INTEGER NOT NULL,
  last_offered_at INTEGER NOT NULL,
  resolved_at INTEGER
);
```

---

## 4. Generalization & Future-Proofing Conventions

### A. Canonical Directory & Symlink Layout

All portable assets follow the [Agent Skills](https://agentskills.io) standard with **one canonical source of truth** and symlinks for harness-specific discovery directories so nothing drifts:

#### Repository layout (this repo)
```
agent-inbox/
├── bin/agent-inbox.mjs           # Unified CLI entrypoint
├── src/                          # 100% harness-agnostic Node >=22.5 / Bun core
│   ├── search.mjs                # Past-session search index (own SQLite file, FTS5)
│   ├── redact.mjs                # Removes secrets before text is indexed
│   ├── db.mjs                    # SQLite WAL + schema migrations
│   ├── core.mjs                  # Layer 1: agents, messages, threads
│   ├── cli.mjs                   # CLI commands, hooks, canonical symlink installer
│   ├── mcp-server.mjs            # Stdio JSON-RPC MCP server
│   ├── workstream.mjs            # (Phase 1) worktree/group detection, emoji, who-owes-whom
│   ├── coord.mjs                 # (Phase 2) workstream status, board, builder reports, answers
│   ├── triage.mjs                # (Phase 2) interactive/JSON human triage inbox
│   └── orch-gate.mjs             # (Phase 3) zero-token Orchestrator decision gate & digest
├── skills/                       # Canonical portable skills (agentskills.io)
│   ├── agent-inbox/SKILL.md      # Layer 1 (shipped)
│   ├── coordinator/SKILL.md      # (Phase 2) workstream coordinator runbook
│   └── orchestrator/SKILL.md     # (Phase 3) cross-workstream orchestrator runbook
├── hooks/                        # Reference hook JSON templates per harness
│   ├── agy-hooks.json
│   ├── claude-hooks.json
│   └── codex-hooks.json
├── adapters/                     # (Phase 4) paper-thin harness-specific UI/manifest wrappers
├── docs/ARCHITECTURE.md          # This document
├── plugin.json / mcp_config.json # Antigravity plugin root
└── .claude-plugin/ / .mcp.json   # Claude Code plugin root
```

#### Machine-local install layout (`agent-inbox init`)
1. **Canonical skill store**: `~/.agents/skills/<skill-name>/`
   - Respects existing symlinks (e.g. `~/.agents/skills -> ~/dotfiles/dot-agents/skills`).
   - Antigravity (`agy`) and Codex read this folder on their own; agy needs no link and no `~/.gemini/config/skills.json` entry. Claude Code does not read it.
2. **Harness skill symlinks** (never duplicate copies):
   - `~/.claude/skills/<skill-name>` → relative symlink to canonical `~/.agents/skills/<skill-name>` (computed against realpaths when the harness skills dir itself is a symlink into dotfiles, e.g. `../../dot-agents/skills/agent-inbox`, or `../../.agents/skills/agent-inbox` when it is a regular directory).
   - `~/.codex/skills/<skill-name>` → relative symlink to canonical `~/.agents/skills/<skill-name>`.
   - `~/.cursor/skills/<skill-name>` / `~/.config/opencode/skills/<skill-name>` (when present) → relative symlink to canonical `~/.agents/skills/<skill-name>`.
   - Safe fallback to directory copy only on filesystems/OSes where symlinks fail.
   - A skill can skip `claude` with `metadata.x-harness-skip` in its frontmatter (used by the agy/Codex versions of Claude Code built-ins such as `code-review` and `ship`). A real folder already at a link's place is moved to `~/.agents/skill-backups/<harness>/`, never deleted. In `~/.agents/skills`, a `.x-harness-shared` file lists the files x-harness wrote, and `init` and `uninstall` replace or remove only those; a folder without the list whose files differ from the bundle is first copied to `~/.agents/skill-backups/agents/`. `uninstall` leaves a folder without the list alone, and neither command follows a symlink below the skill folder or removes a listed path that is no longer a plain file. Harness copies made when a symlink fails carry `.x-harness-copy`, and `uninstall` removes them.
3. **Project-level convention** (for repos like `dupe-com`):
   - Canonical repo skills live in `.agents/skills/<name>/`.
   - `.claude/skills/<name>` symlinks to `../../.agents/skills/<name>`.
   - Canonical repo instructions live in `AGENTS.md`, with `CLAUDE.md` / `GEMINI.md` symlinking or importing it where identical.

### B. Naming Conventions

| Surface | Convention | Example |
| :--- | :--- | :--- |
| Environment variables | Harness-neutral `AGENT_INBOX_*` | `AGENT_INBOX_DB`, `AGENT_INBOX_OWNER`, `AGENT_INBOX_TZ`, `AGENT_INBOX_HARNESS` |
| CLI subcommands | Role-scoped, harness-neutral | `agent-inbox init`, `status`, `watch`, `hook`, `coord ...`, `orch ...`, `triage` |
| MCP tools | Clean `inbox_*` core + opt-in `coord_*` / `orch_*` | Core: `inbox_whoami`, `inbox_register`, `inbox_list_agents`, `inbox_send`, `inbox_check`, `inbox_wait`, `inbox_report`; Coordinator: `coord_status`, `coord_board`, `coord_sessions`; Orchestrator: `orch_check`, `orch_record`, `orch_digest` |
| Live session handles | `<harness>-<workstream-or-role>` | `claude-orch`, `agy-chat-coord`, `codex-chat-tests`, `agy-agent-inbox` |
| Status labels | Generic owner (configurable) | `Waiting on human` (or `Waiting on <AGENT_INBOX_OWNER>`) |
| Worktree folders | `<workstream>-<task>` | `chat-coord`, `chat-neon-review`, `frag-buylinks`, `orchestrator` |

### C. Security & Safety Invariants (Preserved from `dupe-com`)
- **No approval laundering**: Neither Coordinator nor Orchestrator may relay human approvals, `!` shell commands, or merge consent to a builder session.
- **No blind retries on denial**: If a host harness permission mode denies an automated Orchestrator action, log `kind='denied'`, add one digest line, and halt — never delegate to another session.
- **Session-scoped hooks**: Lifecycle hooks match the current host process via ancestor PIDs (`ps -eo pid=,ppid=`), never blocking a session on a sibling's unread messages.
- **Hard rate caps in code**: Orchestrator enforces `<= 3` active lanes per workstream, `<= 10` new lanes per day, and `<= 1` auto-restart per workstream per day inside `orch_record` before any message goes out.

### D. Cross-Harness Project Memory Storage, Symlinks & Auto-Loading

Today, project memories fragment across worktree slugs (e.g. `~/.claude/projects/-Users-...-branches-main/memory/` vs `~/.claude/projects/-Users-...-dupe-com/memory/` vs repo-local `.claude/agent-memory/`), and harnesses like Antigravity (`agy`) or Codex cannot auto-discover `~/.claude/projects/` inside their default shell sandbox even though `agy`'s `read_file` tool can read files there once given the path.

**Canonical design (keyed by git repo identity, not worktree path):**
1. **Canonical store**: `~/.agents/memory/<repo-id>/`
   - `<repo-id>` is derived from the repository's canonical identity (normalized `git remote get-url origin` slug such as `dupe-com--dupe-com`, falling back to `git rev-parse --git-common-dir` hash for local-only repos). Every git worktree of the same repo resolves to the **exact same `<repo-id>`**.
   - Preserves Claude Code's native `MEMORY.md` index (<=200-line budget) + topic markdown files (`*.md`) inside `~/.agents/memory/<repo-id>/`.
2. **Harness symlinks**:
   - `~/.claude/projects/<worktree-slug>/memory` → symlink to `~/.agents/memory/<repo-id>` (created/repaired by `agent-inbox memory link` or `init`, migrating existing split worktree memories cleanly without data loss).
   - Repo-local `.claude/agent-memory/` can either stay versioned in git or symlink to `.agents/memory/` when shared across the team.
3. **Cross-harness auto-loading via `SessionStart` hook**:
   - Because `agy` and Codex do not auto-load Claude memory (and sandboxed shells cannot `ls ~/.claude/projects/`), `agent-inbox hook --harness <agy|codex> --event SessionStart` resolves `<repo-id>` from `cwd`, reads `~/.agents/memory/<repo-id>/MEMORY.md`, and injects the index **plus the resolved absolute base path** (so `agy` can immediately `read_file` any linked topic file directly!).
   - Claude Code skips hook injection for `MEMORY.md` (since it natively loads the symlinked `memory/MEMORY.md` itself — zero double-injection!).
   - All hook wiring is performed by the user-run CLI (`agent-inbox init`) since `agy` sessions cannot edit `~/.gemini/config/*` directly.

---

## 5. Phased Implementation Plan

1. **Phase 0 (Shipped) — Canonical `.agents/` + Symlink Installer**
   - Refactor `agent-inbox init` & `uninstall` to install skills into canonical `~/.agents/skills/<name>/` and create clean relative symlinks in detected harness skill dirs (`~/.claude/skills`, `~/.codex/skills`, etc.), preserving existing dotfiles symlinks and falling back to copy only if symlinks fail.
   - Add automated tests for symlink creation, dotfiles-symlinked skill dirs, idempotency, and uninstall cleanup.
2. **Phase 1 — Roles, Workstreams, Builder Reports & Who-Owes-Whom**
   - Additive `agents` columns (`role`, `workstream`, `worktree_root`, `state`, `state_note`, `pr_url`, `tmux_target`) + `workstreams` table.
   - `src/workstream.mjs`: auto-detect git worktrees, `<ws>-<task>` grouping, deterministic FNV-1a emoji, and thread-derived "who owes whom / nudge?" calculation.
   - `inbox_report` tool (`stuck`, `needs_input`, `done` + PR URL) and enhanced `agent-inbox status` grouped by workstream.
3. **Phase 2 — Coordinator Status, Boards & Human Triage Inbox**
   - `workstream_items`, `board_events`, `human_answers` tables + optional `status-<ws>.md` / `board.md` markdown mirrors.
   - `coord_status`, `coord_board`, `coord_sessions` MCP tools + `agent-inbox triage` interactive/JSON CLI for answering all open `waiting`/`broken` questions across workstreams with instant coordinator wakeup.
   - Canonical `skills/coordinator/SKILL.md`.
4. **Phase 3 — Zero-Token Orchestrator Gate & Digest**
   - Port `gate.ts` → `src/orch-gate.mjs` (0-token diffing, 30m push safety net, 60m stuck lane nudge, queued lane start with 3/ws & 10/day caps, dead-coordinator restart 1/day, offer-once + retry-once).
   - `agent-inbox orch check` / `agent-inbox orch digest` + `orch_check`, `orch_record`, `orch_digest` MCP tools + canonical `skills/orchestrator/SKILL.md`.
5. **Phase 4 — Cross-Harness Memory Sync & Auto-Loading**
   - `agent-inbox memory link` / `status` managing canonical `~/.agents/memory/<repo-id>/` + `~/.claude/projects/<slug>/memory` symlinks.
   - Inject `MEMORY.md` index + resolved base path via `SessionStart` hook for `agy` and `codex` (while skipping Claude Code to avoid double-loading).
6. **Phase 5 — Cross-Harness Launchers, PR Feedback Routing & Thin Adapters**
   - Generic `agent-inbox launch` (pluggable `--harness claude|agy|codex`, tmux tab naming).
   - Optional PR feedback router (`agent-inbox pr-watch`) replacing Claude-only `gh` polling in `coordinator` mod.
   - Thin Claude Code side-panel adapter reading `agent-inbox` SQLite/CLI so Claude users keep their TUI panel while sharing one brain with Antigravity, Codex, OpenCode, and Cursor.
