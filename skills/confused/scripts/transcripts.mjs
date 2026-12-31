// What counts as "the user typed this" or "the agent said this" in each harness's session log.
// One parsed log line in, `{ role, text, t }` or null out. Shared by recent.mjs (this skill) and
// src/search.mjs, so keep it free of imports: `x-harness init` copies this folder elsewhere.

const blocksText = (blocks) =>
  blocks.filter((b) => typeof b?.text === "string" && (!b.type || /text$/.test(b.type))).map((b) => b.text).join("\n");

/** The part of a user message the user wrote, or "" when all of it was injected by the harness. */
export function typedText(raw, { human = false } = {}) {
  let text = String(raw ?? "").trim();
  if (text.startsWith("<command-")) {
    const name = text.match(/<command-name>([^<]*)<\/command-name>/)?.[1] ?? "";
    const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1] ?? "";
    return `${name} ${args}`.trim();
  }
  text = text
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
    .replace(/<\/?pasted_content\b[^>]*>/g, "")
    .trim();
  if (text.startsWith("[Request interrupted")) return "";
  if (text.startsWith("This session is being continued from a previous conversation")) return "";
  if (/^<(bash-|local-command|task-notification)/.test(text)) return "";
  // An unknown leading tag is harness text unless the log says a person sent it.
  return text.startsWith("<") && !human ? "" : text;
}

const message = (role, text, t) => (text ? { role, text, t } : null);

export function claudeMessage(r) {
  if (!r || r.isSidechain || r.isMeta) return null;
  if (r.type === "attachment") {
    // A message typed while the agent was still working is logged only as an attachment.
    const a = r.attachment;
    if (a?.type !== "queued_command" || a.isMeta || a.origin?.kind !== "human") return null;
    const prompt = Array.isArray(a.prompt) ? blocksText(a.prompt) : a.prompt;
    return message("user", typedText(prompt, { human: true }), a.timestamp || r.timestamp);
  }
  const content = r.message?.content;
  if (r.type === "user") {
    if (r.isCompactSummary || (r.origin?.kind && r.origin.kind !== "human")) return null;
    if (Array.isArray(content) && content.some((b) => b?.type === "tool_result")) return null;
    const raw = Array.isArray(content) ? blocksText(content) : content;
    return message("user", typedText(raw, { human: r.origin?.kind === "human" }), r.timestamp);
  }
  if (r.type === "assistant" && Array.isArray(content) && !r.isApiErrorMessage) {
    return message("agent", blocksText(content).trim(), r.timestamp);
  }
  return null;
}

/** Codex files its helper agents (guardian reviews, spawned threads) next to real sessions. */
export const isCodexSubagent = (meta) => Boolean(meta?.source?.subagent);

export function codexMessage(r) {
  const p = r?.payload;
  if (r?.type !== "response_item" || p?.type !== "message" || !Array.isArray(p.content)) return null;
  if (p.role === "assistant") return message("agent", blocksText(p.content).trim(), r.timestamp);
  if (p.role !== "user") return null;
  // One message can mix injected blocks with typed ones, so judge each block.
  const typed = p.content.map((b) => typedText(b?.text)).filter((t) => t && !t.startsWith("# AGENTS.md"));
  return message("user", typed.join("\n"), r.timestamp);
}

export function agyMessage(r) {
  if (typeof r?.content !== "string") return null;
  if (r.type === "PLANNER_RESPONSE") return message("agent", r.content.trim(), r.created_at);
  if (r.type !== "USER_INPUT" || r.source !== "USER_EXPLICIT") return null;
  const request = r.content.match(/<USER_REQUEST>([\s\S]*?)(?:<\/USER_REQUEST>|<ADDITIONAL_METADATA>|$)/);
  return message("user", typedText(request ? request[1] : r.content, { human: Boolean(request) }), r.created_at);
}
