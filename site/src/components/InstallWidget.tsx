"use client";

import { useState, useCallback } from "react";
import { Check, Copy, Sparkles, Terminal } from "lucide-react";

const AGENT_PROMPT =
  "Set up x-harness on this machine from https://github.com/dupe-com/x-harness: verify Node >= 22.5 (or Bun >= 1.1), clone the repo to ~/Work/x-harness (or ~/.local/share/x-harness-src), run `node bin/x-harness.mjs init`, verify with `x-harness status`, and tell me what was configured and to restart my session.";

const MANUAL_COMMANDS = `git clone https://github.com/dupe-com/x-harness.git
node x-harness/bin/x-harness.mjs init
x-harness status`;

type TabKey = "prompt" | "manual";

export function InstallWidget() {
  const [tab, setTab] = useState<TabKey>("prompt");
  const [copiedKey, setCopiedKey] = useState<TabKey | null>(null);

  const handleCopy = useCallback(async (key: TabKey, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2000);
    } catch {
      // Fallback for older/restricted clipboard contexts
      const textarea = document.createElement("textarea");
      textarea.value = text;
      textarea.style.position = "fixed";
      textarea.style.opacity = "0";
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand("copy");
      document.body.removeChild(textarea);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((curr) => (curr === key ? null : curr));
      }, 2000);
    }
  }, []);

  const activeText = tab === "prompt" ? AGENT_PROMPT : MANUAL_COMMANDS;
  const isCopied = copiedKey === tab;

  return (
    <div className="print-card overflow-hidden rounded-2xl">
      {/* Header bar with tabs */}
      <div className="flex flex-col gap-3 border-b-[1.5px] border-ink bg-paper-deep/75 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:px-5">
        <div
          role="tablist"
          aria-label="Install method"
          className="inline-flex rounded-xl border border-ink/20 bg-paper p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === "prompt"}
            onClick={() => setTab("prompt")}
            className={`btn-press inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold ${
              tab === "prompt"
                ? "bg-ink text-crt-ink shadow-xs"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            <Sparkles className="h-3.5 w-3.5 text-gold" aria-hidden="true" />
            Paste into Agent
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "manual"}
            onClick={() => setTab("manual")}
            className={`btn-press inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm font-semibold ${
              tab === "manual"
                ? "bg-ink text-crt-ink shadow-xs"
                : "text-ink-muted hover:text-ink"
            }`}
          >
            <Terminal className="h-3.5 w-3.5 text-vermilion" aria-hidden="true" />
            Manual CLI
          </button>
        </div>

        <button
          type="button"
          onClick={() => handleCopy(tab, activeText)}
          className={`btn-press inline-flex items-center justify-center gap-2 rounded-xl border-[1.5px] border-ink px-4 py-2 text-sm font-semibold ${
            isCopied
              ? "bg-sage text-white"
              : "bg-vermilion text-white shadow-[2px_2px_0_#141413] hover:bg-vermilion-bright"
          }`}
        >
          {isCopied ? (
            <>
              <Check className="h-4 w-4" aria-hidden="true" />
              <span>Copied!</span>
            </>
          ) : (
            <>
              <Copy className="h-4 w-4" aria-hidden="true" />
              <span>
                {tab === "prompt"
                  ? "Copy prompt for Claude / Agy / Codex"
                  : "Copy commands"}
              </span>
            </>
          )}
        </button>
      </div>

      {/* Code / Prompt display */}
      <div className="bg-crt px-5 py-5 text-crt-ink sm:px-6">
        {tab === "prompt" ? (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs font-mono text-crt-muted">
              <span>
                Paste directly into Claude Code, Antigravity (agy), or Codex
              </span>
              <span className="hidden sm:inline text-gold">recommended</span>
            </div>
            <p className="font-mono text-sm leading-relaxed text-crt-ink/95 sm:text-[14.5px]">
              {AGENT_PROMPT}
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between text-xs font-mono text-crt-muted">
              <span>zsh / bash</span>
              <span>Node ≥ 22.5 or Bun ≥ 1.1</span>
            </div>
            <pre className="overflow-x-auto font-mono text-sm leading-relaxed text-crt-ink">
              <code>
                <span className="text-gold">$</span> git clone
                https://github.com/dupe-com/x-harness.git{"\n"}
                <span className="text-gold">$</span> node
                x-harness/bin/x-harness.mjs init{"\n"}
                <span className="text-gold">$</span> x-harness status
              </code>
            </pre>
          </div>
        )}
      </div>

      {/* Footer note */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ink/15 bg-paper-raised px-5 py-3 text-xs text-ink-muted">
        <span>
          Requires <strong className="text-ink">Node ≥ 22.5</strong> or{" "}
          <strong className="text-ink">Bun ≥ 1.1</strong> — zero npm
          dependencies.
        </span>
        <span className="font-mono text-[11px] text-ink-subtle">
          Wires MCP + hooks + ~/.agents/skills + ~/.local/bin/x-harness
        </span>
      </div>
    </div>
  );
}
