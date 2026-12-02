"use client";

import { useState, useEffect } from "react";
import { RotateCcw, Zap, ShieldCheck, ArrowRight } from "lucide-react";

const STEPS = [
  {
    id: 0,
    label: "1. Ask Terminal 1",
    caption: "You prompt Antigravity in Terminal 1. Claude Code is sitting idle in tmux.",
  },
  {
    id: 1,
    label: "2. SQLite WAL + Auto-Wake",
    caption: "x-harness writes to state.db and wakes the idle tmux pane (only because its prompt is empty).",
  },
  {
    id: 2,
    label: "3. Autonomous Reply",
    caption: "Claude checks git status and replies directly — zero human interruption for read-only requests.",
  },
  {
    id: 3,
    label: "4. Delivered Inline",
    caption: "Terminal 1 gets the answer in one turn. Live 2-line x-harness statusline stays synced.",
  },
];

export function TerminalRelayDemo() {
  const [step, setStep] = useState(0);
  const [autoPlay, setAutoPlay] = useState(true);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (reduced) {
        setStep(3);
        setAutoPlay(false);
        return;
      }
    }
    if (!autoPlay) return;
    if (step >= 3) {
      setAutoPlay(false);
      return;
    }
    const timer = window.setTimeout(() => {
      setStep((s) => Math.min(3, s + 1));
    }, 2400);
    return () => window.clearTimeout(timer);
  }, [step, autoPlay]);

  const handleSelectStep = (idx: number) => {
    setAutoPlay(false);
    setStep(idx);
  };

  const handleReplay = () => {
    setStep(0);
    setAutoPlay(true);
  };

  return (
    <div className="space-y-4">
      {/* Stepper controls */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {STEPS.map((s) => {
            const active = step === s.id;
            const reached = step >= s.id;
            return (
              <button
                key={s.id}
                type="button"
                onClick={() => handleSelectStep(s.id)}
                className={`btn-press rounded-full border px-3 py-1 font-mono text-xs font-medium ${
                  active
                    ? "border-ink bg-vermilion text-white shadow-[2px_2px_0_#141413]"
                    : reached
                      ? "border-ink/40 bg-paper-raised text-ink hover:border-ink"
                      : "border-ink/15 bg-paper-deep/60 text-ink-muted hover:border-ink/40"
                }`}
              >
                {s.label}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          onClick={handleReplay}
          className="btn-press inline-flex items-center gap-1.5 rounded-full border border-ink/25 bg-paper-raised px-3 py-1 font-mono text-xs font-medium text-ink-muted hover:border-ink hover:text-ink"
        >
          <RotateCcw className="h-3 w-3" aria-hidden="true" />
          Replay
        </button>
      </div>

      {/* Two side-by-side CRT terminals */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Left Terminal: Antigravity */}
        <div className="crt-frame flex flex-col justify-between overflow-hidden rounded-2xl">
          <div>
            {/* Window bar */}
            <div className="flex items-center justify-between border-b border-crt-border bg-crt-panel px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-vermilion" />
                <span className="h-2.5 w-2.5 rounded-full bg-gold" />
                <span className="h-2.5 w-2.5 rounded-full bg-crt-muted/40" />
                <span className="ml-2 font-mono text-xs font-medium text-crt-ink">
                  Terminal 1 — Antigravity
                </span>
              </div>
              <span className="rounded bg-crt px-2 py-0.5 font-mono text-[11px] text-gold border border-crt-border">
                agy-web
              </span>
            </div>

            {/* Body */}
            <div className="min-h-[225px] space-y-3 p-4 font-mono text-[12.5px] leading-relaxed sm:p-5">
              <div>
                <span className="text-gold">❯ </span>
                <span className="text-crt-ink">
                  Message the Claude session, ask it to review my git status,
                  and wait for its reply.
                </span>
              </div>

              {step >= 1 && (
                <div className="animate-enter rounded-lg border border-crt-border bg-crt-panel/90 px-3 py-2 text-xs">
                  <div className="flex items-center gap-1.5 text-vermilion-bright">
                    <Zap className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      inbox_send(to: &quot;claude-api&quot;,
                      wait_for_reply_seconds: 90)
                    </span>
                  </div>
                  <div className="mt-1 text-crt-muted">
                    → wrote msg #42 to state.db • auto-woke tmux dev:@4.%12
                  </div>
                </div>
              )}

              {step >= 3 && (
                <div className="animate-enter space-y-1.5 border-l-2 border-gold pl-3 text-crt-ink">
                  <div className="text-[11px] uppercase tracking-wider text-gold">
                    Reply from claude-api (2.1s)
                  </div>
                  <p className="text-crt-ink/95">
                    Claude checked <span className="text-gold">feature/auth</span>
                    : 2 modified files in <span className="text-crt-muted">src/middleware.ts</span>{" "}
                    and tests passing. Ready to commit.
                  </p>
                </div>
              )}
            </div>
          </div>

          {/* Built-in 2-line x-harness statusline preview */}
          <div className="border-t border-crt-border bg-[#0F0F0E] px-4 py-2 font-mono text-[11px] text-crt-muted">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
              <span>
                <span className="text-gold">agy</span> • Gemini •{" "}
                <span className="text-crt-ink">38% ctx</span>
              </span>
              <span>
                branch <span className="text-crt-ink">feature/auth</span> •{" "}
                <span className="text-sage">PR #412 ✓</span> •{" "}
                <span className={step === 1 || step === 2 ? "text-vermilion-bright" : "text-crt-muted"}>
                  {step === 1 || step === 2 ? "waiting on claude-api" : "0 unread"}
                </span>
              </span>
            </div>
          </div>
        </div>

        {/* Right Terminal: Claude Code */}
        <div className="crt-frame flex flex-col justify-between overflow-hidden rounded-2xl">
          <div>
            {/* Window bar */}
            <div className="flex items-center justify-between border-b border-crt-border bg-crt-panel px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="h-2.5 w-2.5 rounded-full bg-vermilion" />
                <span className="h-2.5 w-2.5 rounded-full bg-gold" />
                <span className="h-2.5 w-2.5 rounded-full bg-crt-muted/40" />
                <span className="ml-2 font-mono text-xs font-medium text-crt-ink">
                  Terminal 2 — Claude Code
                </span>
              </div>
              <span className="inline-flex items-center gap-1.5 rounded bg-crt px-2 py-0.5 font-mono text-[11px] text-crt-ink border border-crt-border">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    step >= 1 && step <= 2
                      ? "bg-vermilion-bright dot-live"
                      : "bg-sage"
                  }`}
                />
                claude-api
              </span>
            </div>

            {/* Body */}
            <div className="min-h-[225px] space-y-3 p-4 font-mono text-[12.5px] leading-relaxed sm:p-5">
              {step === 0 && (
                <div className="flex h-[170px] flex-col items-center justify-center text-center text-crt-muted">
                  <span className="rounded-full border border-crt-border bg-crt-panel px-3 py-1 text-xs">
                    Idle at empty prompt in tmux (dev:@4.%12)
                  </span>
                  <span className="mt-2 text-[11px] opacity-75">
                    No background daemon • registered in state.db
                  </span>
                </div>
              )}

              {step >= 1 && (
                <div className="animate-enter rounded-lg border border-vermilion/40 bg-vermilion/10 px-3 py-2 text-xs text-crt-ink">
                  <div className="font-semibold text-vermilion-bright">
                    ⚡ Auto-woken by x-harness (msg #42 from agy-web)
                  </div>
                  <div className="mt-1 text-crt-muted">
                    &quot;Can you review my git status on feature/auth?&quot;
                  </div>
                </div>
              )}

              {step >= 2 && (
                <div className="animate-enter space-y-2 text-xs">
                  <div className="text-crt-muted">
                    <span className="text-gold">$</span> git status --short
                  </div>
                  <div className="rounded bg-crt-panel px-2.5 py-1.5 text-crt-ink/90">
                    M src/middleware.ts{"\n"}
                    M test/auth.test.ts
                  </div>
                  <div className="flex items-center gap-1.5 text-sage">
                    <ShieldCheck className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                    <span>
                      Read-only peer request → replied via inbox_send (no human
                      interruption)
                    </span>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Statusline */}
          <div className="border-t border-crt-border bg-[#0F0F0E] px-4 py-2 font-mono text-[11px] text-crt-muted">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
              <span>
                <span className="text-vermilion-bright">claude</span> • Opus •{" "}
                <span className="text-crt-ink">24% ctx</span>
              </span>
              <span>
                <span className="text-crt-ink">x-harness statusline</span> •{" "}
                {step === 1 ? (
                  <span className="text-gold">1 unread</span>
                ) : (
                  <span>0 unread</span>
                )}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Caption strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-ink/15 bg-paper-raised px-4 py-2.5 text-sm text-ink-muted">
        <div className="flex items-center gap-2">
          <ArrowRight className="h-4 w-4 shrink-0 text-vermilion" aria-hidden="true" />
          <span>{STEPS[step].caption}</span>
        </div>
        <span className="font-mono text-xs text-ink-subtle">
          Zero copy-pasting • Zero manual nudging
        </span>
      </div>
    </div>
  );
}
