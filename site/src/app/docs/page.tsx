import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, ExternalLink } from "lucide-react";

export const metadata: Metadata = {
  title: "Docs & Scaling Up",
  description:
    "Complete reference for x-harness: everyday CLI commands, all 14 MCP tools, lifecycle hooks, and opt-in multi-agent workstream coordinators, Human Triage TUI, and zero-token orchestrator gates.",
  alternates: {
    canonical: "https://x-harness.dev/docs",
  },
};

const MESSAGING_TOOLS = [
  {
    name: "inbox_whoami",
    purpose:
      "Show handle, harness, role, workstream, branch, state, and unread count",
  },
  {
    name: "inbox_register",
    purpose:
      "Claim a short handle (e.g. claude-api, agy-review), summary, role, workstream, or PR URL",
  },
  {
    name: "inbox_list_agents",
    purpose:
      "List live sessions across harnesses with role, workstream emoji, state, and who-owes-whom reply status",
  },
  {
    name: "inbox_send",
    purpose:
      'Direct message or "*" broadcast (optional wait_for_reply_seconds + idle tmux auto-wake)',
  },
  {
    name: "inbox_check",
    purpose: "Read unread messages (marks read by default)",
  },
  {
    name: "inbox_wait",
    purpose: "Block up to 110s until a new unread message arrives",
  },
  {
    name: "inbox_report",
    purpose:
      "Report builder status (working, idle, stuck, needs_input, done + PR URL); logs board event & alerts live coordinator",
  },
  {
    name: "memory_info",
    purpose:
      "Return canonical memory directory, MEMORY.md content, and topic files for the current repo",
  },
  {
    name: "session_search",
    purpose:
      "Find past Claude Code, Codex and Antigravity sessions by what was said, with the command to reopen each one",
  },
];

const COORD_TOOLS = [
  {
    name: "coord_status",
    purpose:
      "Read or atomically update workstream status (waiting, broken, in_flight, queued, done), view pending triage answers, and sync optional status-<ws>.md mirror",
  },
  {
    name: "coord_board",
    purpose:
      "Read or append to the workstream's append-only board log (note, report, decision, routed, answer, handback)",
  },
  {
    name: "coord_sessions",
    purpose:
      "List live builder/coordinator sessions in a workstream with state, PR URL, and who-owes-whom status",
  },
  {
    name: "orch_check",
    purpose:
      "Zero-token Orchestrator gate across all workstreams (30m push safety net, 60m stuck lane nudge, queued lane start under caps, dead-coordinator restart)",
  },
  {
    name: "orch_record",
    purpose:
      "Transactionally record an Orchestrator action BEFORE acting (<= 3 lanes/ws, <= 10 lanes/day, <= 1 restart/day; denied halts without retrying)",
  },
  {
    name: "orch_digest",
    purpose: "Render a concise <= 40-line cross-workstream rollup digest",
  },
];

const TOC = [
  { id: "everyday-cli", label: "Everyday CLI" },
  { id: "mcp-tools", label: "All 14 MCP Tools" },
  { id: "fleet-cli", label: "Multi-Agent Fleet CLI" },
  { id: "hooks", label: "Lifecycle Hooks" },
  { id: "architecture", label: "4-Layer Architecture" },
];

export default function DocsPage() {
  return (
    <div className="mx-auto max-w-6xl px-4 py-12 sm:px-6 lg:px-8 lg:py-16">
      <div className="mb-8">
        <Link
          href="/"
          className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-ink-muted transition-colors hover:text-vermilion"
        >
          <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
          Back to overview
        </Link>
        <h1 className="mt-4 font-display text-4xl font-extrabold tracking-tight text-ink sm:text-5xl">
          Docs &amp; Scaling Up
        </h1>
        <p className="mt-3 max-w-2xl text-base leading-relaxed text-ink-muted sm:text-lg">
          Everything in the multi-agent coordination layer is{" "}
          <strong className="text-ink">opt-in</strong>. You never need it for
          everyday cross-harness messaging, shared memory, or handoffs — but
          it&apos;s ready in the same zero-dependency binary when you run
          parallel worktrees.
        </p>
      </div>

      <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
        {/* Sticky Sidebar TOC */}
        <aside className="lg:col-span-3">
          <nav
            aria-label="Documentation sections"
            className="sticky top-24 space-y-1 rounded-2xl border border-ink/15 bg-paper-raised p-4"
          >
            <div className="mb-2 px-2 font-mono text-[11px] font-semibold uppercase tracking-wider text-ink-subtle">
              On this page
            </div>
            {TOC.map((item) => (
              <a
                key={item.id}
                href={`#${item.id}`}
                className="block rounded-lg px-2.5 py-1.5 text-sm font-medium text-ink-muted transition-colors hover:bg-paper-deep hover:text-ink"
              >
                {item.label}
              </a>
            ))}
            <div className="mt-3 border-t border-ink/10 pt-3">
              <a
                href="https://github.com/dupe-com/x-harness/blob/main/docs/ARCHITECTURE.md"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs font-mono text-vermilion hover:underline"
              >
                Full ARCHITECTURE.md
                <ExternalLink className="h-3 w-3" aria-hidden="true" />
              </a>
            </div>
          </nav>
        </aside>

        {/* Main Content */}
        <div className="lg:col-span-9 space-y-14">
          {/* Everyday CLI */}
          <section id="everyday-cli" className="scroll-mt-24 space-y-4">
            <h2 className="font-display text-2xl font-bold text-ink sm:text-3xl">
              Everyday CLI
            </h2>
            <p className="text-sm leading-relaxed text-ink-muted">
              After running{" "}
              <code className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-xs text-ink">
                node x-harness/bin/x-harness.mjs init
              </code>
              , the{" "}
              <code className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-xs text-ink">
                x-harness
              </code>{" "}
              CLI is linked into{" "}
              <code className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-xs text-ink">
                ~/.local/bin/x-harness
              </code>
              .
            </p>
            <div className="crt-frame overflow-hidden rounded-2xl p-5">
              <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-crt-ink sm:text-[13px]">
                <code>{`# Setup & diagnostics
x-harness init                         # Wire MCP, hooks, skills & CLI shim
x-harness status                       # Inspect live agents, hooks & DB health

# Built-in 2-line terminal statusline (zero deps)
x-harness statusline                   # Render statusline for current session
x-harness statusline install           # Wire statusline into Claude Code / agy

# Unified cross-harness handoffs
x-harness handoff path --rotate        # Archive old latest.md, print fresh path

# Auto-wake idle session without tmux
x-harness watch --name agy-review      # Exits 0 with JSON when a message arrives`}</code>
              </pre>
            </div>
          </section>

          {/* All 14 MCP Tools */}
          <section id="mcp-tools" className="scroll-mt-24 space-y-6">
            <div>
              <h2 className="font-display text-2xl font-bold text-ink sm:text-3xl">
                All 14 MCP Tools
              </h2>
              <p className="mt-1.5 text-sm text-ink-muted">
                Exposed over standard stdio MCP to Claude Code, Antigravity,
                Codex, OpenCode, and Cursor.
              </p>
            </div>

            <div className="space-y-3">
              <h3 className="font-display text-lg font-bold text-ink">
                Messaging &amp; Presence (8 tools)
              </h3>
              <div className="overflow-x-auto rounded-2xl border-[1.5px] border-ink bg-paper-raised">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-ink/15 bg-paper-deep/70 font-mono text-xs uppercase tracking-wider text-ink-muted">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Tool</th>
                      <th className="px-4 py-3 font-semibold">Purpose</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink/10">
                    {MESSAGING_TOOLS.map((tool) => (
                      <tr key={tool.name}>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-semibold text-vermilion">
                          {tool.name}
                        </td>
                        <td className="px-4 py-3 text-ink-muted">
                          {tool.purpose}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="font-display text-lg font-bold text-ink">
                Workstream Coordination &amp; Orchestration (6 tools)
              </h3>
              <div className="overflow-x-auto rounded-2xl border-[1.5px] border-ink bg-paper-raised">
                <table className="w-full text-left text-sm">
                  <thead className="border-b border-ink/15 bg-paper-deep/70 font-mono text-xs uppercase tracking-wider text-ink-muted">
                    <tr>
                      <th className="px-4 py-3 font-semibold">Tool</th>
                      <th className="px-4 py-3 font-semibold">Purpose</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-ink/10">
                    {COORD_TOOLS.map((tool) => (
                      <tr key={tool.name}>
                        <td className="whitespace-nowrap px-4 py-3 font-mono text-xs font-semibold text-gold-deep">
                          {tool.name}
                        </td>
                        <td className="px-4 py-3 text-ink-muted">
                          {tool.purpose}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          {/* Multi-Agent Fleet CLI */}
          <section id="fleet-cli" className="scroll-mt-24 space-y-4">
            <h2 className="font-display text-2xl font-bold text-ink sm:text-3xl">
              Multi-Agent Fleet CLI
            </h2>
            <p className="text-sm leading-relaxed text-ink-muted">
              Manage parallel workstreams, answer human triage questions in a
              single TUI, run zero-token orchestrator checks, and route GitHub
              PR review/CI events.
            </p>
            <div className="crt-frame overflow-hidden rounded-2xl p-5">
              <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-crt-ink sm:text-[13px]">
                <code>{`# Workstream Coordinator status, board log & live sessions
x-harness coord status [workstream] [--json]
x-harness coord board <workstream> [--append "Decision..." --kind decision]
x-harness coord sessions [workstream]

# Human Triage Inbox (interactive TUI or scriptable CLI)
x-harness triage                                    # Interactive TUI (y/n/r/d/s/o)
x-harness triage --list                             # Plain-text summary
x-harness triage answer <ws> <id> yes               # Instant coordinator wakeup

# Zero-token Orchestrator gate & digest
x-harness orch check --json                         # 0 LLM tokens when should_wake=false
x-harness orch digest [--mark-looked]

# Cross-harness launcher (tmux or direct) & PR feedback router
x-harness launch --harness codex --role builder --workstream chat --tmux-session dev
x-harness pr-watch --once                           # Route new CI/review/conflict events via gh`}</code>
              </pre>
            </div>
          </section>

          {/* Lifecycle Hooks */}
          <section id="hooks" className="scroll-mt-24 space-y-4">
            <h2 className="font-display text-2xl font-bold text-ink sm:text-3xl">
              Lifecycle Hooks
            </h2>
            <p className="text-sm leading-relaxed text-ink-muted">
              <code className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-xs text-ink">
                x-harness init
              </code>{" "}
              wires lightweight hooks by default (pass{" "}
              <code className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-xs text-ink">
                --no-hooks
              </code>{" "}
              to opt out). All hooks walk the process ancestor tree so sibling
              sessions in the same directory stay isolated.
            </p>
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div className="print-card-sm rounded-2xl p-5">
                <div className="font-display font-bold text-ink">
                  Antigravity (agy)
                </div>
                <div className="mt-1 font-mono text-[11px] text-ink-subtle">
                  ~/.gemini/config/hooks.json
                </div>
                <ul className="mt-3 space-y-1.5 text-xs text-ink-muted">
                  <li>• <strong className="text-ink">SessionStart</strong>: memory + handoff + unread</li>
                  <li>• <strong className="text-ink">PreInvocation</strong>: unread delivery</li>
                  <li>• <strong className="text-ink">PreToolUse</strong>: MEMORY.md budget guard</li>
                  <li>• <strong className="text-ink">Stop</strong>: unread continuation w/ loop guard</li>
                </ul>
              </div>

              <div className="print-card-sm rounded-2xl p-5">
                <div className="font-display font-bold text-ink">
                  Claude Code
                </div>
                <div className="mt-1 font-mono text-[11px] text-ink-subtle">
                  ~/.claude/settings.json
                </div>
                <ul className="mt-3 space-y-1.5 text-xs text-ink-muted">
                  <li>• <strong className="text-ink">SessionStart</strong>: handoff + unread</li>
                  <li>• <strong className="text-ink">UserPromptSubmit</strong>: unread delivery</li>
                  <li>• <strong className="text-ink">PreToolUse</strong>: MEMORY.md budget guard</li>
                  <li>• <strong className="text-ink">Stop</strong>: unread block w/ loop guard</li>
                </ul>
              </div>

              <div className="print-card-sm rounded-2xl p-5">
                <div className="font-display font-bold text-ink">Codex</div>
                <div className="mt-1 font-mono text-[11px] text-ink-subtle">
                  ~/.codex/hooks.json
                </div>
                <ul className="mt-3 space-y-1.5 text-xs text-ink-muted">
                  <li>• <strong className="text-ink">session_start</strong>: memory + handoff + unread</li>
                  <li>• Full stdio MCP support for all 14 tools</li>
                </ul>
              </div>
            </div>
          </section>

          {/* 4-Layer Architecture */}
          <section id="architecture" className="scroll-mt-24 space-y-4">
            <h2 className="font-display text-2xl font-bold text-ink sm:text-3xl">
              4-Layer Architecture
            </h2>
            <p className="text-sm leading-relaxed text-ink-muted">
              All state, coordination logic, and decision gates live in
              zero-dependency Node/Bun + SQLite WAL, while every harness
              integration is a paper-thin adapter.
            </p>
            <div className="space-y-3">
              {[
                {
                  layer: "Layer 4",
                  title: "Thin Harness Adapters & Views",
                  detail:
                    "Claude Code plugin, Antigravity hooks & skills, Codex/OpenCode/Cursor MCP, and terminal views (x-harness status, triage, statusline).",
                },
                {
                  layer: "Layer 3",
                  title: "Orchestrator (Multi-Workstream Oversight)",
                  detail:
                    "Deterministic zero-token gate (orch check), transactional rate caps (<=3 lanes/ws, <=10/day, <=1 restart/day), and <=40-line rollups.",
                },
                {
                  layer: "Layer 2",
                  title: "Coordinator & Workstreams",
                  detail:
                    "Git worktree auto-grouping with deterministic FNV-1a emojis, structured workstream_items, append-only board_events, Human Triage TUI, and PR feedback routing.",
                },
                {
                  layer: "Layer 1",
                  title: "Transport, Presence, Memory & Handoffs",
                  detail:
                    "SQLite WAL (state.db), PID liveness & ancestor-PID scoping, DMs & broadcasts, idle tmux auto-wake, canonical ~/.agents/memory, and once-only handoff pickup.",
                },
              ].map((item) => (
                <div
                  key={item.layer}
                  className="flex flex-col gap-1 rounded-xl border border-ink/15 bg-paper-raised p-4 sm:flex-row sm:items-baseline sm:gap-4"
                >
                  <span className="shrink-0 font-mono text-xs font-bold uppercase tracking-wider text-vermilion">
                    {item.layer}
                  </span>
                  <div>
                    <div className="font-display font-bold text-ink">
                      {item.title}
                    </div>
                    <p className="mt-0.5 text-sm text-ink-muted">
                      {item.detail}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
