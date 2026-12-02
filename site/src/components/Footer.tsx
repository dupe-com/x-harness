import Link from "next/link";

export function Footer() {
  return (
    <footer className="border-t border-ink/15 bg-paper-deep/60">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-10 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8">
        <div className="flex items-center gap-3">
          <img
            src="/x-harness.svg"
            alt="x-harness"
            width={28}
            height={28}
            className="h-7 w-7 shrink-0"
          />
          <div className="text-sm text-ink-muted">
            <span className="font-display font-bold text-ink">x-harness</span>
            <span className="mx-2 text-ink/30">•</span>
            Built by{" "}
            <a
              href="https://dupe.com"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-ink underline decoration-vermilion/60 underline-offset-4 transition-colors hover:text-vermilion"
            >
              Dupe
            </a>
            <span className="mx-2 text-ink/30">•</span>
            MIT License
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-5 text-sm text-ink-muted">
          <Link href="/#install" className="transition-colors hover:text-ink">
            Install
          </Link>
          <Link href="/docs" className="transition-colors hover:text-ink">
            Docs &amp; Scaling Up
          </Link>
          <a
            href="https://github.com/dupe-com/x-harness/blob/main/docs/ARCHITECTURE.md"
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-ink"
          >
            Architecture
          </a>
          <a
            href="https://github.com/dupe-com/x-harness"
            target="_blank"
            rel="noopener noreferrer"
            className="transition-colors hover:text-ink"
          >
            GitHub
          </a>
        </div>
      </div>
    </footer>
  );
}
