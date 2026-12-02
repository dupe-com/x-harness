import Link from "next/link";
import { Github, ArrowUpRight } from "lucide-react";

export function Navbar() {
  return (
    <header className="sticky top-0 z-40 border-b border-ink/15 bg-paper/90 backdrop-blur-md">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between px-4 sm:px-6 lg:px-8">
        <Link
          href="/"
          className="group flex items-center gap-2.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-vermilion rounded-md"
        >
          <img
            src="/x-harness.svg"
            alt="x-harness emblem"
            width={34}
            height={34}
            className="h-8.5 w-8.5 shrink-0 transition-transform duration-200 ease-out group-hover:scale-105"
          />
          <span className="font-display text-lg font-bold tracking-tight text-ink">
            x-harness
          </span>
          <span className="hidden sm:inline-flex items-center rounded-full border border-ink/20 bg-paper-raised px-2 py-0.5 font-mono text-[11px] font-medium text-ink-muted">
            v0.5
          </span>
        </Link>

        <nav
          aria-label="Primary navigation"
          className="flex items-center gap-1 sm:gap-2"
        >
          <Link
            href="/#how-it-works"
            className="hidden md:inline-flex rounded-md px-3 py-1.5 text-sm font-medium text-ink-muted transition-colors duration-150 hover:text-ink"
          >
            How it works
          </Link>
          <Link
            href="/#install"
            className="rounded-md px-3 py-1.5 text-sm font-medium text-ink-muted transition-colors duration-150 hover:text-ink"
          >
            Install
          </Link>
          <Link
            href="/docs"
            className="rounded-md px-3 py-1.5 text-sm font-medium text-ink-muted transition-colors duration-150 hover:text-ink"
          >
            Docs
          </Link>
          <a
            href="https://github.com/dupe-com/x-harness"
            target="_blank"
            rel="noopener noreferrer"
            className="btn-press ml-1 inline-flex items-center gap-1.5 rounded-lg border-[1.5px] border-ink bg-crt px-3 py-1.5 text-sm font-medium text-crt-ink shadow-[2px_2px_0_#E64827] hover:bg-crt-panel"
          >
            <Github className="h-4 w-4" aria-hidden="true" />
            <span className="hidden sm:inline">GitHub</span>
            <ArrowUpRight className="h-3.5 w-3.5 opacity-70" aria-hidden="true" />
          </a>
        </nav>
      </div>
    </header>
  );
}
