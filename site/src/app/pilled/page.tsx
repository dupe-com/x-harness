import type { Metadata } from "next";
import { PilledForm } from "./PilledForm";

export const metadata: Metadata = {
  title: "How do you run your agents?",
  description: "A 5-minute questionnaire for developers who run several AI coding agents at once.",
  alternates: { canonical: "https://x-harness.dev/pilled" },
  robots: { index: false, follow: false },
};

export default function PilledPage() {
  return (
    <div className="paper-grain">
      <section className="mx-auto max-w-3xl px-5 pt-12 pb-20 sm:pt-16">
        <h1 className="font-display text-4xl font-bold leading-[1.05] tracking-tight sm:text-5xl">
          How do you run your agents?
        </h1>
        <p className="mt-4 max-w-2xl text-lg text-ink-muted">
          We&apos;re working on an always-on box for AI coding agents that feels like part of your
          laptop: links open in your browser, screenshots paste, ports just work, and your tabs come
          back after a dropped connection. Before we build more, we want to hear how you work today.
        </p>
        <p className="mt-2 text-sm text-ink-subtle">
          About 5 minutes. Only name and email are required. We use your answers to shape the product
          and may email you once to follow up. We won&apos;t share them or add you to a mailing list.
        </p>
        <PilledForm />
      </section>
    </div>
  );
}
