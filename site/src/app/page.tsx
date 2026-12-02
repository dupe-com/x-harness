import Link from "next/link";
import {
  MessageSquare,
  Zap,
  Brain,
  Repeat,
  PanelBottom,
  Feather,
  ArrowRight,
  Shield,
  Lock,
  Cpu,
  Layers,
  Github,
} from "lucide-react";
import { InstallWidget } from "@/components/InstallWidget";
import { TerminalRelayDemo } from "@/components/TerminalRelayDemo";

const HARNESSES = [
  "Claude Code",
  "Antigravity (agy)",
  "Codex",
  "OpenCode",
  "Cursor",
];

const FEATURES = [
  {
    icon: MessageSquare,
    title: "Cross-harness messaging, hands-free",
    description:
      "Every open session auto-registers with its harness, git branch, tmux pane, and PID. Agents DM, broadcast (*), or send + wait in one call — handling routine read-only requests autonomously.",
  },
  {
    icon: Zap,
    title: "Zero-nudge tmux auto-wake",
    description:
      "Sending a message wakes an idle recipient in tmux automatically — only when its prompt is empty and you're not mid-typing — or triggers a background x-harness watch task.",
  },
  {
    icon: Brain,
    title: "Shared project memory",
    description:
      "Repo-keyed memory lives in ~/.agents/memory/<repo-id>/ so every harness and git worktree shares one MEMORY.md, protected by a PreToolUse budget guard.",
  },
  {
    icon: Repeat,
    title: "Unified cross-harness handoffs",
    description:
      "Run x-harness handoff path --rotate before clearing or switching tools. The next fresh session in any harness picks it up once automatically using shared .picked-up markers.",
  },
  {
    icon: PanelBottom,
    title: "Built-in 2-line statusline",
    description:
      "Zero-dependency x-harness statusline shows context %, model, subagents, git branch, PR badge, unread count, and pinned notes across terminals.",
  },
  {
    icon: Feather,
    title: "Zero daemon, zero ports, zero deps",
    description:
      "Backed by one local SQLite WAL file via built-in node:sqlite or bun:sqlite. Nothing stays running in the background; dead sessions prune automatically by PID.",
  },
];

const JSON_LD = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "SoftwareApplication",
      name: "x-harness",
      applicationCategory: "DeveloperApplication",
      operatingSystem: "macOS, Linux",
      softwareVersion: "0.5.0",
      url: "https://x-harness.dev",
      downloadUrl: "https://github.com/dupe-com/x-harness",
      license: "https://opensource.org/licenses/MIT",
      description:
        "Zero-dependency local runtime for cross-harness messaging, shared project memory, and once-only handoffs across Claude Code, Antigravity (agy), Codex, OpenCode, and Cursor.",
      author: {
        "@type": "Organization",
        name: "Dupe",
        url: "https://dupe.com",
      },
      offers: {
        "@type": "Offer",
        price: "0",
        priceCurrency: "USD",
      },
    },
    {
      "@type": "FAQPage",
      mainEntity: [
        {
          "@type": "Question",
          name: "Which AI coding harnesses does x-harness support?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "x-harness works across Claude Code, Antigravity (agy), Codex, OpenCode, and Cursor using standard stdio MCP servers and lightweight lifecycle hooks backed by a single local SQLite WAL file.",
          },
        },
        {
          "@type": "Question",
          name: "Does x-harness run a background daemon or send data to the cloud?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "No. Everything stays on your machine in ~/.local/share/x-harness/state.db using Node 22.5+'s built-in node:sqlite or Bun's bun:sqlite. There is no cloud relay, no listening socket, no daemon, and zero npm dependencies.",
          },
        },
        {
          "@type": "Question",
          name: "How does x-harness prevent agents from taking unsafe actions on behalf of another session?",
          acceptedAnswer: {
            "@type": "Answer",
            text: "Agents handle routine read-only peer requests autonomously, but x-harness enforces a hard safety boundary: it never relays human approvals, destructive shell commands, or merge consent between sessions.",
          },
        },
      ],
    },
  ],
};

export default function HomePage() {
  return (
    <>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(JSON_LD) }}
      />

      {/* HERO SECTION */}
      <section className="paper-grain relative border-b border-ink/15">
        <div className="mx-auto max-w-6xl px-4 pb-16 pt-12 sm:px-6 sm:pb-20 sm:pt-16 lg:px-8 lg:pt-20">
          <div className="grid grid-cols-1 items-center gap-12 lg:grid-cols-12">
            {/* Left Copy */}
            <div className="lg:col-span-7 space-y-6">
              <div className="inline-flex flex-wrap items-center gap-2 rounded-full border border-ink/20 bg-paper-raised px-3.5 py-1.5 text-xs font-mono text-ink-muted shadow-[2px_2px_0_rgba(20,20,19,0.08)]">
                <span className="h-2 w-2 rounded-full bg-vermilion" />
                <span>0 dependencies</span>
                <span className="text-ink/25">•</span>
                <span>Local SQLite WAL</span>
                <span className="text-ink/25">•</span>
                <span>Node ≥ 22.5 / Bun ≥ 1.1</span>
              </div>

              <h1 className="font-display text-4xl font-extrabold leading-[1.05] tracking-tight text-ink sm:text-5xl lg:text-[56px]">
                Let your AI coding terminals{" "}
                <span className="relative inline-block text-vermilion">
                  talk to each other.
                </span>
              </h1>

              <p className="max-w-xl text-lg leading-relaxed text-ink-muted sm:text-[19px]">
                One local bus for hands-free messaging, shared{" "}
                <code className="rounded bg-paper-deep px-1.5 py-0.5 font-mono text-[15px] text-ink">
                  MEMORY.md
                </code>
                , and once-only handoffs — without vendor lock-in, background
                daemons, or a dependency tree.
              </p>

              {/* CTAs */}
              <div className="flex flex-wrap items-center gap-3 pt-1">
                <a
                  href="#install"
                  className="btn-press inline-flex items-center gap-2 rounded-xl border-[1.5px] border-ink bg-vermilion px-5 py-3 text-sm font-bold text-white shadow-[3px_3px_0_#141413] hover:bg-vermilion-bright"
                >
                  Install in 60 seconds
                  <ArrowRight className="h-4 w-4" aria-hidden="true" />
                </a>
                <Link
                  href="/docs"
                  className="btn-press inline-flex items-center gap-2 rounded-xl border-[1.5px] border-ink bg-paper-raised px-5 py-3 text-sm font-bold text-ink shadow-[3px_3px_0_#141413] hover:bg-paper-deep/60"
                >
                  Docs &amp; Scaling Up
                </Link>
                <a
                  href="https://github.com/dupe-com/x-harness"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3 py-2 text-sm font-semibold text-ink-muted transition-colors hover:text-ink"
                >
                  <Github className="h-4 w-4" aria-hidden="true" />
                  dupe-com/x-harness
                </a>
              </div>

              {/* Supported harnesses strip */}
              <div className="pt-3">
                <div className="mb-2 font-mono text-[11px] uppercase tracking-wider text-ink-subtle">
                  Works across your whole terminal lineup
                </div>
                <div className="flex flex-wrap gap-2">
                  {HARNESSES.map((name) => (
                    <span
                      key={name}
                      className="rounded-lg border border-ink/20 bg-paper-raised px-2.5 py-1 font-mono text-xs font-medium text-ink"
                    >
                      {name}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Right Emblem Showcase */}
            <div className="lg:col-span-5 flex flex-col items-center">
              <div className="relative flex items-center justify-center">
                <img
                  src="/x-harness.svg"
                  alt="x-harness mid-century CRT relay emblem"
                  width={360}
                  height={360}
                  className="h-64 w-64 sm:h-80 sm:w-80 lg:h-[340px] lg:w-[340px] drop-shadow-[0_14px_24px_rgba(20,20,19,0.12)]"
                />
              </div>
              <div className="mt-2 inline-flex items-center gap-2.5 rounded-full border-[1.5px] border-ink bg-crt px-4 py-1.5 font-mono text-xs text-crt-ink shadow-[3px_3px_0_#F4BC4E]">
                <span className="h-2 w-2 rounded-full bg-sage dot-live" />
                <span>state.db</span>
                <span className="text-crt-muted">•</span>
                <span className="text-gold">0 daemons</span>
                <span className="text-crt-muted">•</span>
                <span>0 ports</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* 60-SECOND MAGIC MOMENT DEMO */}
      <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20 lg:px-8">
        <div className="mb-8 flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="font-mono text-xs font-semibold uppercase tracking-widest text-vermilion">
              The 60-second magic moment
            </p>
            <h2 className="mt-1.5 font-display text-3xl font-bold tracking-tight text-ink sm:text-4xl">
              Stop playing human copy-paste router.
            </h2>
          </div>
          <p className="max-w-md text-sm leading-relaxed text-ink-muted">
            Open Claude Code in one terminal and Antigravity or Codex in
            another. Ask one to check with the other — watch it wake up, run,
            and reply straight back.
          </p>
        </div>

        <TerminalRelayDemo />
      </section>

      {/* INSTALL SECTION */}
      <section
        id="install"
        className="scroll-mt-20 border-y border-ink/15 bg-paper-deep/50"
      >
        <div className="mx-auto max-w-4xl px-4 py-16 sm:px-6 sm:py-20 lg:px-8">
          <div className="mb-8 text-center">
            <p className="font-mono text-xs font-semibold uppercase tracking-widest text-vermilion">
              One-command setup
            </p>
            <h2 className="mt-1.5 font-display text-3xl font-bold tracking-tight text-ink sm:text-4xl">
              Install in under a minute
            </h2>
            <p className="mx-auto mt-2.5 max-w-xl text-base text-ink-muted">
              Paste the setup prompt into your favorite coding agent, or run two
              commands in your shell.{" "}
              <code className="rounded bg-paper-raised px-1.5 py-0.5 font-mono text-xs text-ink border border-ink/15">
                x-harness init
              </code>{" "}
              detects every harness you have installed.
            </p>
          </div>

          <InstallWidget />
        </div>
      </section>

      {/* EVERYDAY FEATURES GRID */}
      <section
        id="features"
        className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20 lg:px-8"
      >
        <div className="mb-10 max-w-2xl">
          <p className="font-mono text-xs font-semibold uppercase tracking-widest text-vermilion">
            Built for daily flow
          </p>
          <h2 className="mt-1.5 font-display text-3xl font-bold tracking-tight text-ink sm:text-4xl">
            Everything your terminals need, nothing they don&apos;t.
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((feature) => {
            const Icon = feature.icon;
            return (
              <article
                key={feature.title}
                className="print-card-sm hover-lift rounded-2xl p-6"
              >
                <div className="mb-4 inline-flex h-10 w-10 items-center justify-center rounded-xl border-[1.5px] border-ink bg-paper-deep text-vermilion">
                  <Icon className="h-5 w-5" aria-hidden="true" />
                </div>
                <h3 className="font-display text-lg font-bold text-ink">
                  {feature.title}
                </h3>
                <p className="mt-2 text-sm leading-relaxed text-ink-muted">
                  {feature.description}
                </p>
              </article>
            );
          })}
        </div>
      </section>

      {/* HOW IT WORKS SCHEMATIC */}
      <section
        id="how-it-works"
        className="scroll-mt-20 border-t border-ink/15 bg-paper-deep/40"
      >
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-20 lg:px-8">
          <div className="mb-10 max-w-2xl">
            <p className="font-mono text-xs font-semibold uppercase tracking-widest text-vermilion">
              Architecture
            </p>
            <h2 className="mt-1.5 font-display text-3xl font-bold tracking-tight text-ink sm:text-4xl">
              How it works under the hood
            </h2>
          </div>

          <div className="crt-frame overflow-hidden rounded-2xl p-6 sm:p-8">
            <pre className="overflow-x-auto font-mono text-xs leading-relaxed text-crt-ink sm:text-sm">
              <code>{`Claude Code          Antigravity (agy)          Codex / OpenCode / Cursor
    │                        │                              │
    ├── stdio MCP ───────────┼────────── stdio MCP ─────────┤
    └── lifecycle hooks ─────┴────────── lifecycle hooks ───┘
                                  │
                                  ▼
             ~/.local/share/x-harness/state.db  (SQLite WAL)
              • live agents (PID-checked, tmux pane, branch)
              • direct & broadcast messages + threads
              • optional workstreams, board log & triage answers
                                  │
             ~/.agents/{skills,memory,handoffs}  (canonical files)
              • shared MEMORY.md per git repo + PreToolUse budget guard
              • once-only SessionStart handoff pickup (.picked-up mtime)`}</code>
            </pre>
          </div>

          {/* 3 Guarantees */}
          <div className="mt-6 grid grid-cols-1 gap-4 md:grid-cols-3">
            <div className="rounded-xl border border-ink/15 bg-paper-raised p-5">
              <div className="flex items-center gap-2 font-display font-bold text-ink">
                <Lock className="h-4 w-4 text-vermilion" aria-hidden="true" />
                Everything stays local
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-ink-muted">
                No cloud relay, no account, no listening socket, and no
                background daemon. Just one SQLite WAL file on disk.
              </p>
            </div>

            <div className="rounded-xl border border-ink/15 bg-paper-raised p-5">
              <div className="flex items-center gap-2 font-display font-bold text-ink">
                <Cpu className="h-4 w-4 text-gold-deep" aria-hidden="true" />
                Session-scoped hooks
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-ink-muted">
                Hooks walk your process ancestor tree (<code className="font-mono text-xs">ps</code>) so
                sibling sessions in the same repo never steal or block each
                other&apos;s messages.
              </p>
            </div>

            <div className="rounded-xl border border-ink/15 bg-paper-raised p-5">
              <div className="flex items-center gap-2 font-display font-bold text-ink">
                <Shield className="h-4 w-4 text-sage" aria-hidden="true" />
                Hard safety boundary
              </div>
              <p className="mt-1.5 text-sm leading-relaxed text-ink-muted">
                Routine read-only requests run hands-free, but x-harness never
                relays human approvals, <code className="font-mono text-xs">!</code> commands, or merge
                consent between sessions.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* SCALING UP TEASER */}
      <section className="mx-auto max-w-6xl px-4 py-16 sm:px-6 lg:px-8">
        <div className="crt-frame relative overflow-hidden rounded-2xl p-7 sm:p-10">
          <div className="relative z-10 flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
            <div className="max-w-2xl space-y-3">
              <div className="inline-flex items-center gap-2 rounded-full border border-gold/40 bg-gold/10 px-3 py-1 font-mono text-xs text-gold">
                <Layers className="h-3.5 w-3.5" aria-hidden="true" />
                Opt-in multi-agent fleets
              </div>
              <h2 className="font-display text-2xl font-bold text-crt-ink sm:text-3xl">
                Running parallel git worktrees? Scale up when you&apos;re ready.
              </h2>
              <p className="text-sm leading-relaxed text-crt-muted sm:text-base">
                The everyday layer above is all most people need. When you want
                workstream Coordinators, an interactive Human Triage TUI (
                <code className="font-mono text-crt-ink">x-harness triage</code>
                ), a zero-token Orchestrator gate, tmux session launching, or
                GitHub PR feedback routing — all 14 MCP tools are built right
                in.
              </p>
            </div>

            <Link
              href="/docs"
              className="btn-press inline-flex shrink-0 items-center justify-center gap-2 rounded-xl border-[1.5px] border-crt-ink bg-gold px-5 py-3 text-sm font-bold text-ink shadow-[3px_3px_0_#E64827] hover:bg-[#f7c86b]"
            >
              Explore Docs &amp; 14 MCP Tools
              <ArrowRight className="h-4 w-4" aria-hidden="true" />
            </Link>
          </div>
        </div>

        {/* What this is not */}
        <div className="mx-auto mt-14 max-w-2xl text-center">
          <p className="font-mono text-xs font-semibold uppercase tracking-widest text-ink-subtle">
            What this is not
          </p>
          <p className="mt-2.5 text-base leading-relaxed text-ink-muted">
            Deliberately focused. <strong className="text-ink">x-harness</strong>{" "}
            is not a cloud agent platform, an LLM proxy, or a replacement for
            your harness&apos;s native UI. It&apos;s tiny, zero-dependency local
            connective tissue so whichever coding agents you already love can
            work together cleanly.
          </p>
        </div>
      </section>
    </>
  );
}
