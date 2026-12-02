import { del, list as listBlobs, put } from "@vercel/blob";
import { createHmac } from "node:crypto";
import { NextResponse } from "next/server";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TEXT = 4000;
const MAX_LIST = 30;
const LIMIT_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_FILL_MS = 3000;

// One-way key per visitor so raw IPs are never stored. Keyed with a server-only secret so the
// hash can't be reversed by trying every IPv4 address.
function visitorKey(req: Request): string {
  const ip =
    req.headers.get("x-real-ip") ||
    (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  return createHmac("sha256", process.env.BLOB_READ_WRITE_TOKEN ?? "pilled-local")
    .update(ip)
    .digest("hex")
    .slice(0, 32);
}

async function overLimit(bucket: string): Promise<boolean> {
  try {
    const { blobs } = await listBlobs({ prefix: `${bucket}/`, limit: 100 });
    const since = Date.now() - DAY_MS;
    const stale = blobs.filter((b) => b.uploadedAt.getTime() <= since).map((b) => b.pathname);
    if (stale.length) await del(stale).catch(() => {});
    return blobs.length - stale.length >= LIMIT_PER_DAY;
  } catch (err) {
    console.error("pilled: rate-limit check failed, allowing", err);
    return false;
  }
}

function text(v: unknown, max = MAX_TEXT): string {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

function list(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.trim().slice(0, 200))
    .filter(Boolean)
    .slice(0, MAX_LIST);
}

// One JSON line per request so outcomes show up in Vercel's logs. No names, emails or answers.
function log(outcome: string, extra: Record<string, unknown> = {}) {
  console.log(JSON.stringify({ event: "pilled.submit", outcome, ...extra }));
}

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    log("bad_json");
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  // Very fast sends are flagged and kept in a separate folder, never dropped.
  const elapsed = typeof body.elapsedMs === "number" ? body.elapsedMs : 0;
  const suspect: string[] = [];
  if (elapsed < MIN_FILL_MS) suspect.push(`fast:${elapsed}ms`);

  const key = visitorKey(req);
  const visitor = key.slice(0, 8);
  // Flagged answers get their own quota so they never use up a real visitor's allowance.
  const bucket = `${suspect.length ? "ratelimit-suspect" : "ratelimit"}/${key}`;
  if (await overLimit(bucket)) {
    log("rate_limited", { visitor, flagged: suspect.length > 0 });
    return NextResponse.json(
      { error: "Thanks, we already have a few answers from you today. Please try again tomorrow." },
      { status: 429 },
    );
  }

  const name = text(body.name, 200);
  const email = text(body.email, 320);
  if (!name) {
    log("missing_name", { visitor });
    return NextResponse.json({ error: "Please add your name." }, { status: 400 });
  }
  if (!EMAIL.test(email)) {
    log("bad_email", { visitor });
    return NextResponse.json({ error: "Please add a valid email." }, { status: 400 });
  }

  const response = {
    submittedAt: new Date().toISOString(),
    name,
    email,
    xHandle: text(body.xHandle, 100).replace(/^@/, ""),
    harnesses: list(body.harnesses),
    harnessOther: text(body.harnessOther, 300),
    whereAgentsRun: list(body.whereAgentsRun),
    tools: text(body.tools),
    sessions: text(body.sessions, 50),
    workstreams: text(body.workstreams, 50),
    manage: text(body.manage),
    pains: list(body.pains),
    biggestChallenge: text(body.biggestChallenge),
    lastTimeAway: text(body.lastTimeAway),
    builtFixes: text(body.builtFixes),
    spend: text(body.spend),
    dayOne: text(body.dayOne),
    pilot: text(body.pilot, 50),
    comments: text(body.comments),
    suspect,
    elapsedMs: elapsed,
  };

  const id = `${response.submittedAt.replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  const folder = suspect.length ? "suspect" : "responses";
  try {
    await put(`${folder}/${id}.json`, JSON.stringify(response, null, 2), {
      access: "private",
      contentType: "application/json",
      addRandomSuffix: false,
    });
  } catch (err) {
    log("save_failed", { visitor, error: err instanceof Error ? err.message : String(err) });
    return NextResponse.json({ error: "Couldn't save that. Please try again in a minute." }, { status: 500 });
  }

  await put(`${bucket}/${Date.now()}.txt`, "1", {
    access: "private",
    contentType: "text/plain",
    addRandomSuffix: true,
  }).catch((err) => console.error("pilled: rate-limit marker failed", err));

  const answered = Object.entries(response).filter(
    ([k, v]) => !["submittedAt", "name", "email", "suspect", "elapsedMs"].includes(k) && (Array.isArray(v) ? v.length : v),
  ).length;
  log(suspect.length ? "saved_flagged" : "saved", { visitor, id, folder, elapsedMs: elapsed, answered, suspect });
  return NextResponse.json({ ok: true });
}
