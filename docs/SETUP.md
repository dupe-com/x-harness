# Setup & Reference Guide

One section for every **skill**, **mod**, **hook**, and **CLI command** shipped by `x-harness`: what it does, which harnesses it works in, how to install it, how to verify it, and how to remove it.

For the 60-second quickstart, see [README.md](../README.md). For release history, see [CHANGELOG.md](../CHANGELOG.md).

---

## Shared Settings

### Context-Window Warning Tiers (`200K` yellow / `300K` red)

Both `x-harness statusline` and the Claude Code `context-coach` mod read the same threshold setting in priority order:

1. Env vars: `X_HARNESS_CONTEXT_YELLOW` and `X_HARNESS_CONTEXT_RED`
2. Config file: `~/.config/x-harness/config.json` (respects `XDG_CONFIG_HOME`):
   ```json
   {
     "context": {
       "yellow": 200000,
       "red": 300000
     }
   }
   ```
3. Defaults: `200000` (yellow) and `300000` (red)

`context.autoHandoffPercent` in the same file (or `X_HARNESS_CONTEXT_AUTO_HANDOFF`) turns on the `context-coach` mod's [auto handoff](../mods/context-coach/README.md#auto-handoff-off-by-default). Claude Code only: Codex and agy ignore it. It is off unless set.

### Agents that need you: blocked / done state and iTerm alerts (Claude Code, tmux)

When a Claude Code session waits at a permission prompt, or finishes a turn while you are looking at another pane, x-harness marks it and tells you:

| Event | State | Alert |
|---|---|---|
| `Notification` (`permission_prompt`, `elicitation_dialog`, `elicitation_url_dialog`) | `blocked` | always: "<tab>: needs you (…)" |
| `PostToolUse` / `PostToolUseFailure` while `blocked` (the prompt was approved) | `working` | none |
| `UserPromptSubmit` | `working` | none |
| `Stop` | `done`, or `idle` if you are looking at that pane | "<tab>: finished" when not looking |
| `SessionStart` / `SessionEnd` | `idle` / cleared | none |

- **Where the state lives:** the tmux pane option `@agent_state` (plus `@agent_state_at`, epoch seconds), and the `attention` / `attention_at` columns of the session's row in the x-harness DB. `attention` is separate from `state`, which stays what the agent reports to its coordinator.
- **tmux formats** can read it without any script, e.g. `#{n:#{S:#{W:#{P:#{?#{==:#{@agent_state},blocked},x,}}}}}` counts blocked panes. agent-mac-ops ships a status-bar count and tab colors built on this.
- **Alerts** are iTerm notifications (OSC 9) written to the agent's pane. A `tmux -CC` client gets them as-is. A normal tmux client needs `set -g allow-passthrough all`.
- **"Looking at it"** means the pane is the active pane of the active window of a session a normal tmux client is attached to. Under `tmux -CC` only, tmux's active window need not follow the iTerm tab in front, so a finished turn is always marked `done` and alerted; agent-mac-ops' iTerm tab-color script clears `done` within a few seconds for the tab you are actually looking at.
- **Not covered:** denying a prompt fires no hook, so the pane stays `blocked` until you send the next message. If two tools run in parallel and one finishes while the other still waits for approval, the finished one clears `blocked`. A nested `claude -p` run inside a session's pane does not touch that pane's state or its terminal signal.
- **Cost per tool call:** `PostToolUse` checks one marker file (`$TMPDIR/x-harness-blocked/<session id>`, written while the session is blocked) and exits when it is absent.
- **Opt out:** `X_HARNESS_ALERTS=0`, or `{ "terminal": { "alerts": false } }` in `~/.config/x-harness/config.json`, turns the notifications off; the state is still recorded.

### Terminal Agent Status Signal (OSC 7501 — Herdr / Ghostty)

`x-harness` automatically emits the open **OSC 7501 Program Status Protocol** escape sequence (`ESC ] 7501 ; state=<idle|working|blocked|done|error>[:kind=question][:app=<harness>][:title=<b64>][:msg=<b64>] ST`) from `inbox_report` and lifecycle hooks (`SessionStart`, `PreInvocation`/`UserPromptSubmit`, `Stop`) directly to the pane TTY (never to MCP/hook `stdout`), so terminals like [Herdr](https://herdr.dev/) and Ghostty show live per-pane status across every harness.

- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Enabled by default after `x-harness init`.
- **Inside tmux (`allow-passthrough`):** When `TMUX` is set, `x-harness` automatically wraps OSC 7501 in a tmux DCS passthrough envelope (`ESC P tmux; ... ESC \`, doubling inner ESC bytes). To let tmux 3.3+ forward the sequence to your outer terminal, add to `~/.tmux.conf`:
  ```tmux
  set -g allow-passthrough all   # or `on` for active pane only
  ```
  *Limitation:* An outer terminal (like Herdr) owns one PTY per tmux client, not per inner tmux pane. Multi-pane tmux windows share one client status; for 1:1 per-pane status in Herdr, run agents directly in Herdr panes (or separate tmux clients / `tmux -CC` windows).
- **Verify:** Run with a capture file target:
  ```bash
  X_HARNESS_OSC_7501_TTY=/tmp/osc.log node -e 'import("./src/osc7501.mjs").then(m => m.emitOsc7501({ state: "working", app: "claude" }))' && cat -v /tmp/osc.log
  ```
  You should see `^[]7501;state=working:app=claude^[\` (or wrapped in `^[Ptmux;...^[\` inside tmux).
- **Opt out / disable:** Set `X_HARNESS_OSC_7501=0` in your shell, or add to `~/.config/x-harness/config.json`:
  ```json
  {
    "terminal": {
      "osc7501": false
    }
  }
  ```

### Four-Bucket "Who Needs Me" Views

`x-harness status`, `x-harness triage --list`, and `x-harness orch digest` (`orch_digest`) all group sessions and workstreams into four stable buckets in fixed phone-scan order:

1. **Needs you** (`needs_input`, `stuck`, `broken`, `waiting`, or unread messages)
2. **Done** (completed tasks / `done` state)
3. **Working** (actively running / `in_flight`)
4. **Idle** (resting / `queued` with nothing waiting)

---

## Skills

`x-harness init` copies every bundled skill into `~/.agents/skills/<name>`. How each harness finds it:

| Harness | How it gets the skill |
|---|---|
| Antigravity (`agy`) | Reads `~/.agents/skills` on its own. No link and no `skills.json` entry needed. |
| Codex | Reads `~/.agents/skills` on its own. x-harness also links each skill into `~/.codex/skills`. |
| Claude Code | Does **not** read `~/.agents/skills`. x-harness links each skill into `~/.claude/skills`. |
| Cursor, OpenCode | x-harness links each skill into `~/.cursor/skills` / `~/.config/opencode/skills` when that folder exists. |

**Skipping a harness.** A skill can stay out of a harness by listing it in its frontmatter:

```yaml
metadata:
  x-harness-skip: claude
```

`init` then makes no link for that harness, and removes an earlier x-harness link if there is one.
Only `claude` can be skipped. A live probe showed Claude Code sees a skill only through the link.
agy and Codex read `~/.agents/skills` directly, and whether Cursor and OpenCode do is unverified,
so skipping them could not be promised. `init` warns about any other value and ignores it. `uninstall` removes x-harness links from every harness, whatever the list says.

**Your own skills are kept.** If a harness folder already has a real folder with the same name as
a bundled skill (an older copy, or one you wrote), `init` moves it to
`~/.agents/skill-backups/<harness>/<name>-<time>` before linking, and prints where it went. Folders
x-harness copied itself (when a symlink couldn't be made) carry a `.x-harness-copy` marker and are
replaced without a backup.

**The shared folder `~/.agents/skills/<name>`** needs more care. agy and Codex users often keep
their own skills there under common names such as `ship`, and other tools add files to x-harness's
folders (for example a `handoff` hook script). So x-harness keeps a list of the files it wrote in a
`.x-harness-shared` file in each folder, and only ever replaces or removes files on that list:

- If the list is there, `init` refreshes those files and removes any the bundle no longer ships.
  Other files stay.
- If there is no list and a bundled file would overwrite different content, `init` first copies
  the whole folder to `~/.agents/skill-backups/agents/<name>-<time>`. It copies rather than moves,
  so scripts in the folder keep working. Expect this once for skills whose text changed since an
  install made before the list existed. Nothing is lost.
- `uninstall` removes the listed files, and the folder only if nothing else is left in it. It
  leaves a folder without the list alone, since it can't tell x-harness's files from yours.
- Neither command writes or deletes through a symlink inside the folder, and neither touches a
  listed file that you have replaced with a folder.

`uninstall` also removes x-harness's links and its marked copies in harness folders. It does not
move backups back; it prints where they are.

**agy and `~/.gemini/config/skills.json`.** If that file also points agy at `~/.claude/skills`,
a same-name skill there won over the one in `~/.agents/skills` in a live probe on 2026-12-08
(one observation; it is the reverse of the order we expected). After `init` the Claude entry is a link to the shared copy,
so both resolve to the same files. An old real folder in `~/.claude/skills` shadows the shared
copy in agy until `init` moves it aside.

**agy's list budget.** agy caps its skill list by total characters, descriptions included, so
bundled skill descriptions stay under 400 characters (a test enforces this).

### `x-harness`
- **What it does:** Teaches an agent how to message peer sessions, check its inbox, report builder status, and share repo memory over the local `x-harness` MCP tools.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `ls -la ~/.agents/skills/x-harness/SKILL.md` and ask your agent to call `inbox_whoami`.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/x-harness`).

### `handoff`
- **What it does:** Compacts a long session into a structured handoff document (`latest.md`) that the next fresh session in the same directory picks up automatically once.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **`/handoff all`:** In the Orchestrator session, asks every live lane whose context is at or above the yellow tier to write its handoff, then reports which tabs are ready for `/clear`. It never clears or restarts a lane. Only a line you type starts it.
- **Verify:** Run `x-harness handoff path --rotate` or type `/handoff` in a session; verify a fresh session in that directory loads it once.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/handoff`).

### `new-lane`
- **What it does:** Spins up a fresh git worktree and launches a warm session in your chosen harness (`agy`, `claude`, `codex`, `opencode`, `cursor`) with a starter prompt and cleanup reminder.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `x-harness launch --worktree test-lane --harness agy --dry-run`
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/new-lane`).

### `coordinator`
- **What it does:** Guides a Coordinator session managing multiple parallel builder worktrees using `coord_status`, `coord_board`, `coord_sessions`, and `x-harness triage`.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `ls -la ~/.agents/skills/coordinator/SKILL.md` and run `x-harness coord status`.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/coordinator`).

### `orchestrator`
- **What it does:** Guides a multi-workstream Orchestrator session using deterministic zero-token `orch_check` gates, transactional rate caps (`orch_record`), and `<=40`-line rollups.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** `x-harness orch check --json`
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/orchestrator`).

### `reviews`
- **What it does:** Works through the review comments already left on a GitHub PR: fixes what is actionable, replies, resolves handled threads and posts a summary. Runs in a background agent where the harness has one, otherwise inline.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Needs:** `gh`, authenticated.
- **Install:** `x-harness init`
- **Verify:** type `/reviews` on a branch with an open PR.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/reviews`).

### `rebased`
- **What it does:** Rebases the current branch onto the remote default branch and resolves conflicts one step at a time. Never pushes.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** type `/rebased` on a feature branch.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/rebased`).

### `done`
- **What it does:** Answers "are we done here? can I exit and clean up?" for one session. It checks for uncommitted or unpushed work, the PR's state, unfinished tasks from the conversation and other live sessions in the same folder, then says Finished, Safe to exit but not finished, or Not safe to exit. When the session is finished and in a linked worktree, it removes the worktree and local branch after one yes (`/done clean` skips the question and lists any local ignored files it deleted, such as `.env.local`). It never forces a removal and never touches the main checkout. For a whole workstream, a coordinator's `/cleanup` does the same job across many sessions.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Needs:** `gh`, authenticated, for the PR checks. Without it, `/done` reports that it could not check the PR.
- **Install:** `x-harness init`
- **Verify:** type `/done` in a session on a feature branch.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/done`).

### `confused`
- **What it does:** Catches you up when you've lost track: what this session, or the last ones in this folder, was working on, where it stands, what is left, and the one next step. Its script (`scripts/recent.mjs`) reads past session logs from every Claude Code account folder (`~/.claude*`) and from Codex. For a question about a topic it runs `x-harness search`, which covers every folder. It also uses the branch, the PR and the handoff note. It reads only. Named `confused` because Claude Code has a built-in `/recap` (a one-line summary of the current session), and a skill with that name would replace it.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor. The recent-sessions script reads Claude Code and Codex logs; topic search also covers Antigravity.
- **Install:** `x-harness init`
- **Verify:** `node ~/.agents/skills/confused/scripts/recent.mjs --cwd <a folder you worked in>`, or type `/confused` in a fresh session.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/confused`).

### `post-merge`
- **What it does:** Turns "the PR merged" into a checked done-state. If the repo has its own post-merge skill (`.claude/skills/post-merge` or `.agents/skills/post-merge`), it follows that one. Without the handover, this user-level skill would replace the repo's version in Claude Code. Otherwise it builds a checklist from the PR's changed files and description (migrations, env vars, infra, scheduled jobs, releases, flags), checks the merge commit's runs and deployments, updates the ticket and names the next step. It never changes production without a yes for each item.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Needs:** `gh`, authenticated.
- **Install:** `x-harness init`
- **Verify:** type `/post-merge <number>` for a merged PR.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/post-merge`).

### `update-team`
- **What it does:** Drafts a short Slack message (a new post or a thread reply) and a ticket comment about what just shipped, shows the exact text and sends it only after a yes. Without Slack or tracker tools, it gives text ready to paste.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `x-harness init`
- **Verify:** type `/update-team` after a merge; nothing is sent until you say yes.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/update-team`).

### `code-review`, `simplify`, `security-review`, `ship`
Versions of Claude Code's built-in commands for the harnesses that don't have them. They use the
same names, so `/code-review` works the same way in every harness, and they carry
`x-harness-skip: claude` so Claude Code keeps its own built-ins.

- **`code-review`:** reviews the current diff, or a PR, for real bugs, ranked, each with `file:line` evidence. Read-only unless `--fix`.
- **`simplify`:** cleans up the current change for reuse, simplicity and efficiency, and applies the fixes. Quality only, no bug hunting.
- **`security-review`:** reviews the pending change for high-confidence, exploitable security issues.
- **`ship`:** commits, pushes and opens a PR (or updates the open one). Never merges.
- **Harnesses:** Antigravity (`agy`), Codex, OpenCode, Cursor. Not Claude Code.
- **Install:** `x-harness init`
- **Verify:** `x-harness status` lists them with `[skips claude]`; `ls ~/.claude/skills/code-review` should not exist.
- **Remove:** `x-harness uninstall` (or `rm -rf ~/.agents/skills/<name>`).

---

## Mods (Claude Code Plugins)

### `context-coach` *(Claude Code only)*
- **What it does:** Warns once when a session crosses your shared yellow (`200K`) or red (`300K`) context tier via a toast, a note on the next user prompt, and an above-prompt band with a one-key `h` (`/handoff`) button. With `context.autoHandoffPercent` set, a session that reaches that share of its window writes its handoff, clears itself, and continues as a fresh session (interactive sessions only, never coordinators or orchestrators).
- **Harnesses:** **Claude Code only** (uses Claude Code's plugin UI mod API).
- **Install:**
  ```bash
  claude plugin marketplace add dupe-com/x-harness
  claude plugin install context-coach@x-harness --scope user
  ```
  *(Ensure `/handoff` is installed via `x-harness init` so the `Hand off` button works.)*
- **Verify:** Restart Claude Code and run `/context-coach` to view the current context breakdown and active zone (`green` / `yellow` / `red`).
- **Remove:** `claude plugin uninstall context-coach@x-harness`

---

## Lifecycle Hooks

All lifecycle hooks are wired automatically by `x-harness init` (pass `--no-hooks` to skip) and removed cleanly by `x-harness uninstall`.

### `SessionStart` hook
- **What it does:** Injects shared repo `MEMORY.md` (on Antigravity & Codex), loads any fresh once-only handoff document (`.picked-up` mtime guard), and surfaces unread inbox messages at session startup.
- **Harnesses:** Claude Code (`~/.claude/settings.json`), Antigravity (`~/.gemini/config/hooks.json`), Codex (`~/.codex/hooks.json`).
- **Install:** `x-harness init`
- **Verify:** `x-harness status` (shows hook status per harness) or `echo '{"cwd":"'$PWD'"}' | x-harness hook --harness claude --event SessionStart`.
- **Remove:** `x-harness uninstall` (or re-run `x-harness init --no-hooks`).

### `PreInvocation` / `UserPromptSubmit` hook
- **What it does:** Checks for unread messages scoped to this session's process tree right before a turn runs and injects them as context.
- **Harnesses:** Antigravity (`PreInvocation`), Claude Code (`UserPromptSubmit`).
- **Install:** `x-harness init`
- **Verify:** Send a DM to a session via `inbox_send` and submit a prompt; the unread notice appears automatically.
- **Remove:** `x-harness uninstall`

### `PreToolUse` (`MEMORY.md` budget guard)
- **What it does:** Blocks writes that would push a project's `MEMORY.md` over its line/byte budget (200 lines / 25 KB), instructing the agent to move detail into topic files.
- **Harnesses:** Claude Code, Antigravity (`agy`).
- **Install:** `x-harness init`
- **Verify:** `x-harness status` (confirms hook wiring); tested end-to-end in `npm test`.
- **Remove:** `x-harness uninstall`

### `Stop` hook
- **What it does:** Keeps a session awake for one more turn if an unread peer message arrived while it was finishing, with a built-in loop guard and ancestor-PID scoping.
- **Harnesses:** Claude Code, Antigravity (`agy`).
- **Install:** `x-harness init`
- **Verify:** Send a DM while a peer session is mid-turn; the `Stop` hook surfaces the message when the turn finishes.
- **Remove:** `x-harness uninstall`

---

## CLI Commands

All commands ship inside the single zero-dependency `x-harness` CLI (`~/.local/bin/x-harness`, symlinked by `x-harness init`).

### `x-harness init`
- **What it does:** Detects installed harnesses and wires MCP configs, lifecycle hooks, `~/.agents/skills/`, `~/.local/bin/x-harness`, and optional status line.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** `git clone https://github.com/dupe-com/x-harness.git && node x-harness/bin/x-harness.mjs init`
- **Verify:** `x-harness status`
- **Remove:** `x-harness uninstall`

### `x-harness update` *(alias: `x-harness upgrade`)*
- **What it does:** Fetches the latest commits from git, displays release notes from `CHANGELOG.md` and a diff of local skills/hooks/extensions against your current version, fast-forwards the checkout (`--ff-only`), and re-runs the newly updated `x-harness init`. Pass `--check` (or `--dry-run`) to preview without modifying anything, `--no-pull` to only re-sync local files, or `--json` for machine-readable output.
- **Harnesses:** All (CLI).
- **Install:** Included with `x-harness init`. (On older installs before `update` existed, run `git pull --ff-only && node bin/x-harness.mjs init` in your clone once.)
- **Verify:** `x-harness update --check` and `x-harness --version`
- **Remove:** `x-harness uninstall`

### `x-harness status`
- **What it does:** Prints configured harnesses, hook health, shared memory directory status, online sessions, and workstreams.
- **Harnesses:** All (CLI).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness status`
- **Remove:** `x-harness uninstall`

### `x-harness statusline`
- **What it does:** Renders a zero-dependency 2-line terminal status line (context % using shared 200K/300K tiers, 5h/7d rate limits, model, subagents, git branch, PR badge, unread count, pinned notes, and optional `--brief` sitrep rows).
- **Harnesses:** Antigravity (`agy`), Claude Code.
- **Install:** `x-harness statusline install --only agy,claude` (add `--force` to replace an existing custom `statusLine`).
- **Verify:** `echo '{"cwd":"'$PWD'","model":{"display_name":"Claude"},"context_window":{"used_percentage":15,"total_input_tokens":45000}}' | x-harness statusline`
- **Remove:** Remove the `statusLine` entry from `~/.claude/settings.json` or `~/.gemini/antigravity-cli/settings.json`.

### `x-harness sitrep`
- **What it does:** Lists live local (and optional SSH remote) sessions with AI-distilled 1-line briefs (`ASK`, `DONE`, `NOW`, `NEXT`) generated via lean Haiku (`claude -p --model haiku`, ~18× cheaper with `--no-session-persistence --tools "" --strict-mcp-config --setting-sources ""`).
- **Harnesses:** Claude Code sessions (CLI usable from any terminal; optional `X_HARNESS_SITREP_REMOTE=<ssh-host>`).
- **Install:** Included with `x-harness init`; enable statusline rows with `x-harness statusline --brief` or `X_HARNESS_SITREP=1`.
- **Verify:** `x-harness sitrep list`
- **Remove:** Unset `X_HARNESS_SITREP` and optionally `rm -rf ~/.cache/sitrep`.

### `x-harness messages`
- **What it does:** Displays a human-facing delivery and read-receipt feed (`UNREAD` / `NUDGED HH:MM` / `SURFACED HH:MM` / `READ HH:MM`) with live `--follow` streaming.
- **Harnesses:** All (CLI reading `state.db`).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness messages --limit 10` (or `x-harness messages --follow`).
- **Remove:** `x-harness uninstall`

### `x-harness search`
- **What it does:** Finds past sessions by what you typed and what the agent replied, across every folder. Shows the best match per session with its date, folder, harness and the command that reopens it. Agents have the same search as the `session_search` MCP tool.
- **Harnesses:** Claude Code (every `~/.claude*` account folder), Codex and Antigravity (`agy`). Subagent logs and `x-harness sitrep` runs are left out.
- **Install:** Included with `x-harness init`. The first search builds the index and shows progress; later ones read only what is new. There is no background process.
- **Options:** `--project <name|path>`, `--harness <claude|codex|agy>`, `--days <n>`, `--limit <n>`, `--json`, `--max-seconds <n>` (stop updating the index after n seconds and search what is there) and `--rebuild`. Use single quotes around the question, because the shell changes `$100` inside double quotes. Put `"double quotes"` inside it to match an exact phrase.
- **What is stored:** Only message text, never tool calls, tool output or thinking. Private keys, API keys, tokens and passwords are replaced with `[redacted]` before anything is written. This works by pattern, so an unusual secret with no telltale words around it can be missed. The index is `search-index.db` next to `state.db`, readable only by you (`X_HARNESS_SEARCH_DB` moves it). x-harness never uploads, syncs or bundles it; a backup of your whole disk can include it.
- **Leaving folders out:** List folder names or paths in `~/.config/x-harness/config.json`, for example `{ "search": { "exclude": ["private-lane", "~/Work/secret-project"] } }`, or set `X_HARNESS_SEARCH_EXCLUDE` (comma-separated). A session with any message sent from such a folder is not indexed, and one already indexed is erased on the next search. Sessions elsewhere that only mention the folder are still indexed. While the list is set, a session whose folder is not known is left out too.
- **Deleted logs:** Harnesses delete old logs. Messages already indexed still show up, marked as impossible to reopen. A rebuild reads only the logs that exist, so it forgets the rest. An update that changes the index format or the secret rules rebuilds it automatically.
- **Removed worktrees:** Claude Code can reopen a session only from the folder it started in. If that folder is gone, the command creates it again, empty.
- **Project names:** `--project shop` matches `shop`, `shop-web` and `my-shop/branches/x`, but not `workshop`.
- **JSON:** `version` is `1`. New fields may be added; a renamed or removed field raises it. `index.complete` is `false` when a time limit left logs unread: run the search again.
- **Verify:** `x-harness search 'something you worked on' --limit 3`
- **Remove:** `x-harness uninstall --purge`, or delete `search-index.db`, `search-index.db-wal` and `search-index.db-shm`.

### `x-harness memory`
- **What it does:** Inspects, locates, or symlinks a repository's canonical shared memory directory (`~/.agents/memory/<repo-id>/`).
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness memory status`
- **Remove:** Standard filesystem symlink (`rm` the symlink in `~/.claude/projects/<slug>/memory` if desired; canonical files remain untouched).

### `x-harness handoff`
- **What it does:** Prints or rotates (`--rotate`) the canonical hashed handoff file path (`latest.md`) for the current worktree or named session.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Included with `x-harness init`.
- **`x-harness handoff candidates [--json]`:** Lists live lanes (Claude Code sessions in a workstream folder) with their context size, read from each transcript, and a verdict: `ask`, `busy`, `written`, `ok`, `unknown`, `by_hand` or `self`. Read-only. Exits 1 when the list is incomplete.
- **Verify:** `x-harness handoff status`
- **Remove:** `rm -rf ~/.agents/handoffs` (and `x-harness uninstall` to remove pickup hooks).

### `x-harness watch`
- **What it does:** Blocks until a new unread message arrives for `--name <handle>`, prints the message JSON to stdout, and exits `0` to wake background tasks.
- **Harnesses:** All (especially Antigravity and Claude Code background tasks outside tmux).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness watch --name test-agent --timeout 2`
- **Remove:** `x-harness uninstall`

### `x-harness launch`
- **What it does:** Creates or reuses a git worktree (`--worktree <name>`) and launches a warm session in any harness (`--harness agy|claude|codex|opencode|cursor`) in tmux or directly.
- **Harnesses:** Claude Code, Antigravity (`agy`), Codex, OpenCode, Cursor.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness launch --worktree demo-lane --harness agy --dry-run`
- **Remove:** `x-harness uninstall`

### `x-harness coord`
- **What it does:** Reads or updates structured workstream status (`waiting`, `broken`, `in_flight`, `queued`, `done`), append-only board logs, and live workstream sessions.
- **Harnesses:** All (CLI + `coord_*` MCP tools).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness coord status`
- **Remove:** `x-harness uninstall`

### `x-harness triage`
- **What it does:** Opens an interactive TUI (`y`/`n`/`r`/`d`/`s`/`o`) or scriptable CLI to answer pending Coordinator questions and wake the waiting Coordinator immediately.
- **Harnesses:** All (CLI).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness triage --list`
- **Remove:** `x-harness uninstall`

### `x-harness orch`
- **What it does:** Runs the deterministic zero-token Orchestrator gate (`orch check --json`), transactional rate-limit ledger (`orch record`), and `<=40`-line rollup (`orch digest`).
- **Harnesses:** All (CLI + `orch_*` MCP tools).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness orch check --json`
- **Remove:** `x-harness uninstall`

### `x-harness pr-watch`
- **What it does:** Polls tracked GitHub PRs via `gh` (`--once` or `--interval <s>`) and routes new CI failures, review decisions, and merge conflicts to the owning builder/coordinator.
- **Harnesses:** All (CLI; requires authenticated `gh`).
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness pr-watch --once --dry-run`
- **Remove:** `x-harness uninstall`

### `x-harness uninstall`
- **What it does:** Removes all `x-harness` MCP registrations, lifecycle hooks, bundled skills (unless `--keep-skill`), and the `~/.local/bin/x-harness` symlink (add `--purge` to delete `state.db` and the search index).
- **Harnesses:** All.
- **Install:** Included with `x-harness init`.
- **Verify:** `x-harness uninstall && x-harness status`
- **Remove:** `rm -rf ~/Work/x-harness` (or wherever you cloned the repo).
