"use client";

import { track } from "@vercel/analytics";
import { useRef, useState, type FormEvent, type ReactNode } from "react";

const HARNESSES = ["Claude Code", "Codex", "Antigravity (agy)", "Cursor", "OpenCode", "Gemini CLI", "Aider", "GitHub Copilot"];
const WHERE = [
  "On my laptop",
  "Always-on machine at home or the office",
  "Cloud VM or server I rent",
  "Codespaces, Coder or another dev container",
  "Hosted agents (Codex cloud, Claude on the web, Devin…)",
];
const SESSIONS = ["1", "2–3", "4–6", "7–10", "11–20", "More than 20"];
const WORKSTREAMS = ["1", "2–3", "4–6", "More than 6"];
const PAINS = [
  "Agents stop when my laptop sleeps or I close the lid",
  "Links from a remote agent don't open in my laptop's browser",
  "Copying text out of a remote terminal",
  "Pasting screenshots or images into a remote agent",
  "Getting my tabs and panes back after a dropped connection",
  "Reaching dev servers and ports on a remote machine",
  "Knowing which session is stuck or needs me",
  "Checking on sessions from my phone",
  "Agents can't hand off or share context with each other",
  "Context and memory get lost between sessions",
  "Keeping secrets and API keys off the remote box",
  "Running out of laptop memory or CPU",
  "Cost of models or machines",
];
const PILOT = ["Yes, sign me up", "Maybe, tell me more", "Not right now"];

type State = { status: "idle" | "sending" | "done" | "error"; message?: string };

function Field({ label, hint, children }: { label: ReactNode; hint?: string; children: ReactNode }) {
  return (
    <label className="block">
      <span className="block font-semibold">{label}</span>
      {hint && <span className="mt-0.5 block text-sm text-ink-subtle">{hint}</span>}
      <span className="mt-2 block">{children}</span>
    </label>
  );
}

function Group({ legend, hint, children }: { legend: string; hint?: string; children: ReactNode }) {
  return (
    <fieldset>
      <legend className="font-semibold">{legend}</legend>
      {hint && <p className="mt-0.5 text-sm text-ink-subtle">{hint}</p>}
      <div className="mt-3 flex flex-wrap gap-2">{children}</div>
    </fieldset>
  );
}

function Chip({ name, value, type }: { name: string; value: string; type: "checkbox" | "radio" }) {
  return (
    <label className="cursor-pointer">
      <input type={type} name={name} value={value} className="peer sr-only" />
      <span className="inline-block rounded-md border-[1.5px] border-ink bg-paper-raised px-3 py-2 text-[15px] leading-snug transition peer-checked:bg-ink peer-checked:text-paper peer-focus-visible:ring-2 peer-focus-visible:ring-vermilion peer-focus-visible:ring-offset-2 peer-focus-visible:ring-offset-paper">
        {value}
      </span>
    </label>
  );
}

const input =
  "w-full rounded-md border-[1.5px] border-ink bg-paper-raised px-3 py-2.5 text-base text-ink placeholder:text-ink-subtle focus:outline-none focus:ring-2 focus:ring-vermilion";

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="print-card mt-8 space-y-6 rounded-lg p-5 sm:p-7">
      <h2 className="font-display text-2xl font-bold tracking-tight">{title}</h2>
      {children}
    </section>
  );
}

export function PilledForm() {
  const [state, setState] = useState<State>({ status: "idle" });
  const loadedAt = useRef(Date.now());
  const started = useRef(false);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const one = (k: string) => String(fd.get(k) ?? "");
    const pains = fd.getAll("pains").map(String);
    if (one("painOther").trim()) pains.push(`Other: ${one("painOther").trim()}`);
    const payload = {
      name: one("name"),
      email: one("email"),
      xHandle: one("xHandle"),
      elapsedMs: Date.now() - loadedAt.current,
      harnesses: fd.getAll("harnesses").map(String),
      harnessOther: one("harnessOther"),
      whereAgentsRun: fd.getAll("whereAgentsRun").map(String),
      tools: one("tools"),
      sessions: one("sessions"),
      workstreams: one("workstreams"),
      manage: one("manage"),
      pains,
      biggestChallenge: one("biggestChallenge"),
      lastTimeAway: one("lastTimeAway"),
      builtFixes: one("builtFixes"),
      spend: one("spend"),
      dayOne: one("dayOne"),
      pilot: one("pilot"),
      comments: one("comments"),
    };
    setState({ status: "sending" });
    track("pilled_submit_click", { seconds: Math.round(payload.elapsedMs / 1000) });
    try {
      const res = await fetch("/api/pilled", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        track("pilled_submit_error", { status: res.status });
        setState({ status: "error", message: data.error || "Something went wrong. Please try again." });
        return;
      }
      track("pilled_submit_saved");
      setState({ status: "done" });
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      track("pilled_submit_error", { status: "network" });
      setState({ status: "error", message: "Couldn't reach the server. Check your connection and try again." });
      console.error(err);
    }
  }

  function onFirstInput() {
    if (started.current) return;
    started.current = true;
    track("pilled_started");
  }

  if (state.status === "done") {
    return (
      <div className="print-card mt-10 rounded-lg p-7">
        <h2 className="font-display text-3xl font-bold tracking-tight">Thank you.</h2>
        <p className="mt-3 text-lg text-ink-muted">
          Your answers are in. If you said yes to the pilot, we&apos;ll email you when there&apos;s
          something to try.
        </p>
      </div>
    );
  }

  return (
    <form onSubmit={onSubmit} onInput={onFirstInput} onChange={onFirstInput} className="mt-6">
      <Section title="About you">
        <div className="grid gap-5 sm:grid-cols-2">
          <Field label={<>Name <span className="text-vermilion">*</span></>}>
            <input id="name" name="name" required autoComplete="name" className={input} />
          </Field>
          <Field label={<>Email <span className="text-vermilion">*</span></>}>
            <input id="email" name="email" type="email" required autoComplete="email" className={input} />
          </Field>
        </div>
        <Field label="X handle" hint="Optional">
          <input id="xHandle" name="xHandle" placeholder="@yourhandle" className={input} />
        </Field>
      </Section>

      <Section title="How you work today">
        <Group legend="Which coding agents do you use?" hint="Pick all that apply.">
          {HARNESSES.map((h) => <Chip key={h} name="harnesses" value={h} type="checkbox" />)}
        </Group>
        <Field label="Any others?">
          <input id="harnessOther" name="harnessOther" className={input} />
        </Field>
        <Group legend="Where do your agents run?" hint="Pick all that apply.">
          {WHERE.map((w) => <Chip key={w} name="whereAgentsRun" value={w} type="checkbox" />)}
        </Group>
        <Field
          label="What tools and services hold it together?"
          hint="Terminal, tmux or similar, editor, how you connect to remote machines, hosting. For example: Ghostty + tmux, Tailscale, a Mac mini at home."
        >
          <textarea id="tools" name="tools" rows={3} className={input} />
        </Field>
        <Group legend="How many agent sessions do you usually have running at once?">
          {SESSIONS.map((s) => <Chip key={s} name="sessions" value={s} type="radio" />)}
        </Group>
        <Group legend="How many separate projects or workstreams at once?">
          {WORKSTREAMS.map((s) => <Chip key={s} name="workstreams" value={s} type="radio" />)}
        </Group>
        <Field
          label="How do you keep track of them all?"
          hint="Tabs, worktrees, a coordinator agent, notes, notifications, nothing at all."
        >
          <textarea id="manage" name="manage" rows={3} className={input} />
        </Field>
      </Section>

      <Section title="What gets in the way">
        <Group legend="Which of these bother you?" hint="Pick all that apply.">
          {PAINS.map((p) => <Chip key={p} name="pains" value={p} type="checkbox" />)}
        </Group>
        <Field label="Something else?">
          <input id="painOther" name="painOther" className={input} />
        </Field>
        <Field label="What's the biggest challenge in your setup right now?">
          <textarea id="biggestChallenge" name="biggestChallenge" rows={3} className={input} />
        </Field>
        <Field label="Think of the last time you left agents running while you were away. Where were they running, and what went wrong?">
          <textarea id="lastTimeAway" name="lastTimeAway" rows={3} className={input} />
        </Field>
        <Field label="What have you built or installed to work around these problems?" hint="Scripts, aliases, settings, apps. Links welcome.">
          <textarea id="builtFixes" name="builtFixes" rows={3} className={input} />
        </Field>
      </Section>

      <Section title="Looking ahead">
        <Field label="What do you pay today for machines and agent tools, roughly per month? Who pays, you or your company?">
          <input id="spend" name="spend" className={input} />
        </Field>
        <Field label="If a 10-minute install made a remote box feel like part of your laptop, what would it have to do on day one for you to keep using it?">
          <textarea id="dayOne" name="dayOne" rows={3} className={input} />
        </Field>
        <Group legend="Want to try an early version?">
          {PILOT.map((p) => <Chip key={p} name="pilot" value={p} type="radio" />)}
        </Group>
        <Field label="Anything else? Feedback, ideas, complaints.">
          <textarea id="comments" name="comments" rows={4} className={input} />
        </Field>
      </Section>

      <div className="mt-8 flex flex-wrap items-center gap-4">
        <button
          type="submit"
          disabled={state.status === "sending"}
          className="btn-press print-card-sm rounded-md bg-vermilion px-6 py-3 font-semibold text-paper disabled:opacity-60"
          style={{ backgroundColor: "#E64827" }}
        >
          {state.status === "sending" ? "Sending…" : "Send my answers"}
        </button>
        {state.status === "error" && <p role="alert" className="text-vermilion-deep">{state.message}</p>}
      </div>
    </form>
  );
}
