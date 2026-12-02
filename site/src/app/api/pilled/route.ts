import { put } from "@vercel/blob";
import { NextResponse } from "next/server";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_TEXT = 4000;
const MAX_LIST = 30;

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

export async function POST(req: Request) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  }

  if (text(body.website)) return NextResponse.json({ ok: true });

  const name = text(body.name, 200);
  const email = text(body.email, 320);
  if (!name) return NextResponse.json({ error: "Please add your name." }, { status: 400 });
  if (!EMAIL.test(email)) return NextResponse.json({ error: "Please add a valid email." }, { status: 400 });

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
  };

  const id = `${response.submittedAt.replace(/[:.]/g, "-")}-${crypto.randomUUID().slice(0, 8)}`;
  try {
    await put(`responses/${id}.json`, JSON.stringify(response, null, 2), {
      access: "private",
      contentType: "application/json",
      addRandomSuffix: false,
    });
  } catch (err) {
    console.error("pilled: blob write failed", err);
    return NextResponse.json({ error: "Couldn't save that. Please try again in a minute." }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}
