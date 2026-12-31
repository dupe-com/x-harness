import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openSqliteFile } from "../src/db.mjs";
import { ALL_TOOLS } from "../src/mcp-server.mjs";
import { redactSecrets } from "../src/redact.mjs";
import { parseSearchArgs, removeSearchIndex, resumeCommand, SEARCH_HARNESSES, SEARCH_JSON_VERSION, searchSessions, searchTerms } from "../src/search.mjs";
import { SITREP_PROMPT_LEAD } from "../src/sitrep.mjs";
import { agyMessage, claudeMessage, codexMessage } from "../skills/confused/scripts/transcripts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(ROOT, "bin", "x-harness.mjs");
const TMP = mkdtempSync(join(tmpdir(), "x-harness-search-"));
const HOME = join(TMP, "home");
const WORK = join(TMP, "work", "acme-shop");
const DB = join(TMP, "data", "search-index.db");
const NOW = Date.now();
const at = (minutesAgo) => new Date(NOW - minutesAgo * 60_000).toISOString();

const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
const put = (path, rows) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof rows === "string" ? rows : jsonl(rows));
  return path;
};
const slug = (dir) => dir.replace(/[^A-Za-z0-9]/g, "-");
const claudeLog = (id, cwd = WORK, root = ".claude") => join(HOME, root, "projects", slug(cwd), `${id}.jsonl`);
const typed = (text, min = 10, extra = {}) => ({ type: "user", cwd: WORK, timestamp: at(min), message: { role: "user", content: text }, ...extra });
const reply = (text, min = 9, extra = {}) => ({
  type: "assistant",
  cwd: WORK,
  timestamp: at(min),
  message: { role: "assistant", content: [{ type: "thinking", thinking: "zebrathought" }, { type: "text", text }] },
  ...extra,
});
const search = (query, options = {}) => searchSessions(query, { dbPath: DB, home: HOME, env: {}, ...options });
const ids = async (query, options) => (await search(query, options)).results.map((r) => r.session_id);
const env = { ...process.env, HOME, USERPROFILE: HOME, X_HARNESS_SEARCH_DB: DB, X_HARNESS_DB: join(TMP, "data", "state.db") };
for (const name of ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_SESSION_ID", "CODEX_THREAD_ID", "X_HARNESS_SEARCH_EXCLUDE", "XDG_CONFIG_HOME", "TMUX", "TMUX_PANE"]) delete env[name];
const cli = (args, extra = {}) => spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { ...env, ...extra }, cwd: TMP });

try {
  mkdirSync(WORK, { recursive: true });

  // --- What counts as typed or replied ---
  {
    assert.equal(claudeMessage(typed("ship it")).text, "ship it");
    for (const lead of ["", "<command-message>reviews</command-message>\n"]) {
      const command = `${lead}<command-name>/reviews</command-name>\n<command-args>41 please</command-args>`;
      assert.equal(claudeMessage(typed(command)).text, "/reviews 41 please");
    }
    assert.equal(claudeMessage(typed([{ type: "image" }, { type: "text", text: "look at this" }])).text, "look at this");
    assert.equal(claudeMessage(typed("fix it<system-reminder>secret plan</system-reminder>")).text, "fix it");
    assert.equal(claudeMessage(typed("<div> is wrong here", 1, { origin: { kind: "human" } })).text, "<div> is wrong here");
    for (const injected of [
      typed("hello", 1, { isMeta: true }),
      typed("hello", 1, { isSidechain: true }),
      typed("hello", 1, { origin: { kind: "peer" } }),
      typed("summary", 1, { isCompactSummary: true }),
      typed("<task-notification>x</task-notification>"),
      typed("[Request interrupted by user]"),
      typed([{ type: "tool_result", content: "output" }, { type: "text", text: "injected" }]),
      reply("API error", 1, { isApiErrorMessage: true }),
      { type: "system", content: "hello" },
      null,
    ]) {
      assert.equal(claudeMessage(injected), null, JSON.stringify(injected));
    }
    const queued = (kind) => ({ type: "attachment", timestamp: at(1), attachment: { type: "queued_command", prompt: "also do this", origin: { kind } } });
    assert.equal(claudeMessage(queued("human")).text, "also do this");
    assert.equal(claudeMessage(queued("peer")), null);

    const codex = (role, ...texts) => ({ type: "response_item", timestamp: at(1), payload: { type: "message", role, content: texts.map((text) => ({ type: "input_text", text })) } });
    assert.equal(codexMessage(codex("user", "# AGENTS.md instructions", "<environment_context>x</environment_context>", "real question")).text, "real question");
    assert.equal(codexMessage(codex("user", "# AGENTS.md instructions", "<environment_context>x")), null);
    assert.equal(codexMessage(codex("developer", "rules")), null);

    const agy = (type, content, source = "USER_EXPLICIT") => agyMessage({ type, source, content, created_at: at(1) });
    assert.equal(agy("USER_INPUT", "<USER_REQUEST>\nadd a flag\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>").text, "add a flag");
    assert.equal(agy("USER_INPUT", "<USER_REQUEST>\ncut short").text, "cut short");
    assert.equal(agy("PLANNER_RESPONSE", "done", "MODEL").role, "agent");
    assert.equal(agy("GENERIC", "tool output", "MODEL"), null);
  }

  // --- Secrets. Every one is made up here and assembled at run time, so none is in this file ---
  const alnum = (n) => Array.from({ length: n }, (_, i) => "aB3xK9mQ7tZ2"[(i * 5 + (i >> 2)) % 12]).join("");
  const pem = (label) => `-----BEGIN ${label}PRIVATE KEY-----\n${alnum(64)}\n${alnum(64)}\n`;
  const secrets = {
    anthropic: ["sk-", `ant-api03-${alnum(40)}`],
    openai: ["sk-", `proj-${alnum(40)}`],
    langfuse: ["sk-", "lf-1b2c3d4e-0000-4000-8000-abcdefabcdef"],
    stripe: ["sk_", `live_${alnum(24)}`],
    github: ["gh", `p_${alnum(36)}`],
    githubFine: ["github_", `pat_${alnum(50)}`],
    slack: ["xox", `b-1234567890-${alnum(24)}`],
    aws: ["AK", "IAIOSFODNN7EXAMPLE"],
    google: ["AI", `za${alnum(35)}`],
    groq: ["gs", `k_${alnum(40)}`],
    posthog: ["ph", `x_${alnum(40)}`],
    linear: ["lin_", `api_${alnum(40)}`],
    jwt: ["ey", `J${alnum(30)}.eyJ${alnum(30)}.${alnum(30)}`],
    tinybird: ["p.", `eyJ${alnum(60)}.${alnum(27)}`],
    bare: ["", alnum(44)],
    hex64: ["", "0123456789abcdef".repeat(4)],
  };
  {
    for (const [name, parts] of Object.entries(secrets)) {
      const secret = parts.join("");
      const out = redactSecrets(`before ${secret} after`);
      assert.ok(!out.includes(secret.slice(-16)), `${name}: ${out}`);
      assert.ok(out.startsWith("before ") && out.endsWith(" after"), `${name} keeps the words around it: ${out}`);
    }
    assert.equal(redactSecrets(`https://example.com/files/${alnum(32)}/summary.html`), "https://example.com/files/[redacted]/summary.html");
    const inContext = [
      (s) => `postgres://admin:${s}@db.internal:5432/shop`,
      (s) => `redis://:${s}@cache:6379`,
      (s) => `DATABASE_PASSWORD=${s}`,
      (s) => `export SHOP_SIGNING_KEY="${s}"`,
      (s) => `{"apiKey": "${s}"}`,
      (s) => `client_secret: '${s}'`,
      (s) => `password: ${s}`,
      (s) => `the password for staging is ${s}`,
      (s) => `Authorization: Bearer ${s}`,
      (s) => `curl -H "x-api-key: ${s}" https://api.example.com`,
      (s) => `curl -u admin:${s} https://api.example.com`,
      (s) => `mytool --token ${s} --verbose`,
      (s) => `https://example.com/cb?access_token=${s}&x=1`,
      (s) => `https://hooks.slack.com/services/T000/B000/${s}`,
      (s) => `Cookie: session=${s}; theme=dark`,
      (s) => `{\\"password\\": \\"${s}\\"}`,
      (s) => `**Password:** ${s}`,
      (s) => `| password | ${s} |`,
      (s) => `password -> ${s}`,
      (s) => `password:\n${s}`,
      (s) => `password: ab,${s};x`,
      (s) => `password: <${s}>`,
      (s) => `password: $${s}`,
      (s) => `password: true${s}`,
      (s) => `password: $${s.replace("-", "")}`,
      (s) => `my password's ${s}`,
      (s) => `password is: ${s}`,
      (s) => `tokens: ["${s}"]`,
      (s) => `export DEPLOY_TOKEN ${s}`,
      (s) => `mysql -uroot -p${s} shop`,
      (s) => `login: sam / ${s}`,
      (s) => `recovery phrase: apple river ${s} cloud`,
    ];
    for (const make of inContext) {
      const out = redactSecrets(make("hunter2-Zq9"));
      assert.ok(!out.includes("hunter2") && !out.includes("Zq9"), out);
    }
    for (const [text, secret] of [
      ["Pass: hunter2-Zq9", "hunter2"],
      ["DB_PASS: hunter2-Zq9", "hunter2"],
      ['password := "hunter2-Zq9"', "hunter2"],
      ["user/pass: sam / hunter2-Zq9", "hunter2"],
      ["ACCESS_TOKEN=12345678", "12345678"],
      ["X-API-Key: 1234567890", "1234567890"],
      ['DB_PASSWORD="trueBlue567"', "trueBlue567"],
      ["password=%April2026!", "April2026"],
      ['the password is "correct horse battery staple"', "horse"],
    ]) {
      assert.ok(!redactSecrets(text).includes(secret), text);
    }
    for (const label of ["", "RSA ", "OPENSSH ", "EC "]) {
      const whole = redactSecrets(`key:\n${pem(label)}-----END ${label}PRIVATE KEY-----\nthanks`);
      assert.ok(!whole.includes("aB3") && whole.endsWith("thanks"), whole);
      assert.ok(!redactSecrets(pem(label)).includes("aB3"), "a key block cut off before its END line");
    }
    // Text people do search for survives.
    for (const kept of [
      "why did we cap refunds at $100 per order?",
      "commit 4fe90d4a1b2c3d4e5f60718293a4b5c6d7e8f901 in PR #35",
      "session 12345678-1234-4234-8234-123456789abc",
      "max_tokens: 4096 and tokens = 120000",
      "read process.env.API_KEY; password: ${DB_PASSWORD}; token: string",
      "password: <your-password> and API_KEY=$MY_KEY and secret: {{ vault.secret }}",
      "all tests pass: 45 of 45, first pass: done",
      "the token budget is 200K and the password reset page is broken",
      "/Users/sam/Work/acme-shop/branches/checkout-express-v2/src/components/CheckoutSummary.tsx",
      "the secret is to start small, and the token is missing",
      "task-management-and-re-implementation-of-the-npm-package-layout",
      "http://localhost:3000/products?page=2&sort=price",
      `https://claude.ai/code/session_${alnum(24)}`,
    ]) {
      assert.equal(redactSecrets(kept), kept);
    }
  }

  // Hostile input must not hang a search.
  for (const piece of ["a", "a:", "password", "password ", "token for ", 'token="', "-----BEGIN PRIVATE KEY-----", "http://", "| ", "mysql ", "eyJaaaaaaaaaa.", "A_", " "]) {
    const started = Date.now();
    redactSecrets(piece.repeat(Math.ceil(100_000 / piece.length)));
    assert.ok(Date.now() - started < 2000, `slow on ${JSON.stringify(piece)}: ${Date.now() - started}ms`);
  }

  // --- One machine with all three harnesses ---
  const dbSecret = "tr0ub4dor-horse";
  put(claudeLog("claude-refund"), [
    typed("why did we cap refunds at $100?"),
    reply(`Because the fraud review flagged bigger ones. The database is postgres://admin:${dbSecret}@db/shop and the key is ${secrets.github.join("")}`),
    { type: "user", cwd: WORK, timestamp: at(8), message: { role: "user", content: [{ type: "tool_result", content: "walrustool output" }] } },
    { type: "assistant", cwd: WORK, timestamp: at(8), message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "walruscommand" } }] } },
    typed("walrusmeta", 7, { isMeta: true }),
  ]);
  put(join(HOME, ".claude", "projects", slug(WORK), "claude-refund", "subagents", "agent-1.jsonl"), [typed("walrussubagent")]);
  put(claudeLog("claude-sitrep"), [typed(`${SITREP_PROMPT_LEAD} for a developer. Tail: refunds walrussitrep`)]);
  put(claudeLog("claude-old"), [typed("old refunds question", 60 * 24 * 40)]);
  symlinkSync(join(HOME, ".claude", "projects"), (mkdirSync(join(HOME, ".claude-personal")), join(HOME, ".claude-personal", "projects")));
  put(claudeLog("claude-work", WORK, ".claude-work"), [typed("the gift card banner")]);

  const codexId = "00000000-1111-7222-8333-444444444444";
  const codexLog = (id, source, text) =>
    put(join(HOME, ".codex", "sessions", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${id}.jsonl`), [
      { type: "session_meta", timestamp: at(30), payload: { id, cwd: WORK, source } },
      { type: "response_item", timestamp: at(30), payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
      { type: "response_item", timestamp: at(29), payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Moved the refunds banner." }] } },
      { type: "response_item", timestamp: at(29), payload: { type: "function_call_output", output: "walrusoutput" } },
    ]);
  codexLog(codexId, "cli", "move the refunds banner");
  codexLog("00000000-1111-7222-8333-555555555555", { subagent: { other: "guardian" } }, "walrusguardian refunds");

  const brain = (id, file) => join(HOME, ".gemini", "antigravity-cli", "brain", id, ".system_generated", "logs", file);
  const agyRow = (content) => [{ type: "USER_INPUT", source: "USER_EXPLICIT", created_at: at(20), content: `<USER_REQUEST>${content}</USER_REQUEST>` }];
  put(brain("agy-1", "transcript.jsonl"), agyRow("refunds page needs <truncated 90 bytes>"));
  put(brain("agy-1", "transcript_full.jsonl"), agyRow("refunds page needs a giraffe illustration"));
  put(brain("agy-child", "transcript_full.jsonl"), agyRow("walruschild refunds"));
  {
    const db = await openSqliteFile(join(HOME, ".gemini", "antigravity-cli", "conversation_summaries.db"));
    db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT, nesting_depth INTEGER, parent_conversation_id TEXT)");
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, 0, '')", "agy-1", JSON.stringify([pathToFileURL(WORK).href]));
    db.run("INSERT INTO conversation_summaries VALUES (?, ?, 1, 'agy-1')", "agy-child", JSON.stringify([pathToFileURL(WORK).href]));
    db.close();
  }

  // --- First build, results and filters ---
  {
    const res = await search("why did we cap refunds at $100?");
    assert.equal(res.version, SEARCH_JSON_VERSION);
    assert.equal(res.results[0].session_id, "claude-refund");
    assert.equal(res.results[0].matched_all_words, true);
    assert.equal(res.index.complete, true);
    assert.equal(res.index.sessions, 5, "each real log once: the symlinked account adds nothing");
    if (process.platform !== "win32") {
      assert.equal(statSync(DB).mode & 0o777, 0o600);
    }

    // Every result shows its own text (node:sqlite once returned the first match for all of them).
    const all = await search("refunds");
    assert.deepEqual(new Set(all.results.map((r) => r.session_id)), new Set(["claude-refund", "claude-old", codexId, "agy-1"]));
    assert.equal(new Set(all.results.map((r) => r.text)).size, 4);
    for (const r of all.results) assert.match(r.text, /refunds/);

    for (const hidden of ["walrustool", "walruscommand", "walrusmeta", "walrussubagent", "walrussitrep", "walrusoutput", "walrusguardian", "walruschild", "zebrathought"]) {
      assert.deepEqual(await ids(hidden), [], hidden);
    }
    assert.deepEqual(await ids("giraffe"), ["agy-1"], "agy: the full transcript, not the shortened one");

    assert.deepEqual(await ids("refunds", { harness: "codex" }), [codexId]);
    assert.ok(!(await ids("refunds", { days: 7 })).includes("claude-old"));
    assert.equal((await ids("refunds", { limit: 2 })).length, 2);
    assert.equal((await ids("refunds", { project: "acme-shop" })).length, 4);
    assert.equal((await ids("refunds", { project: dirname(WORK) })).length, 4);
    assert.deepEqual(await ids("refunds", { project: `${WORK.slice(0, -1)}/` }), [], "a path matches whole folders only");
    assert.deepEqual(await ids("refunds", { project: "other" }), []);
    assert.ok(!(await ids("refunds", { excludeSession: "claude-refund" })).includes("claude-refund"));

    // Nothing a person types can break the query.
    for (const odd of ['"', "???", "a AND", "NOT refunds OR (", "refunds* NEAR/2", "col:refunds", '"unclosed refunds', "l'été", "\0", "-refunds"]) {
      assert.ok(Array.isArray((await search(odd)).results), odd);
    }
    assert.deepEqual(searchTerms('why did we "cap refunds" at $100'), ['"cap refunds"', '"100"']);
    assert.deepEqual(searchTerms("what is it"), ['"what"', '"is"', '"it"'], "only common words: search them anyway");
    assert.deepEqual(await ids('"cap refunds"'), ["claude-refund"]);
    assert.deepEqual(await ids('"refunds cap"'), []);

    // No secret reaches the index file or its log.
    for (const suffix of ["", "-wal"]) {
      if (!existsSync(DB + suffix)) continue;
      const bytes = readFileSync(DB + suffix);
      assert.ok(!bytes.includes(dbSecret) && !bytes.includes(secrets.github[1]) && !bytes.includes("tr0ub4dor"), `secret in index${suffix}`);
    }
    assert.match((await search("fraud review")).results[0].text, /\[redacted\]/);
  }

  // --- Reopen commands ---
  {
    const one = async (q) => (await search(q)).results[0].resume;
    assert.equal(await one("cap refunds"), `cd ${WORK} && claude --resume claude-refund`);
    assert.equal(await one("gift card"), `cd ${WORK} && CLAUDE_CONFIG_DIR=${join(HOME, ".claude-work")} claude --resume claude-work`);
    assert.equal(await one("move banner"), `cd ${WORK} && codex resume ${codexId}`);
    assert.equal(await one("giraffe"), `cd ${WORK} && agy --conversation agy-1`);
    const gone = { sessionId: "s", cwd: "/gone/it's here", logAvailable: true, folderExists: false };
    assert.equal(resumeCommand({ ...gone, harness: "claude" }), `mkdir -p '/gone/it'\\''s here' && cd '/gone/it'\\''s here' && claude --resume s`);
    assert.equal(resumeCommand({ ...gone, harness: "codex" }), "codex resume s");
    assert.equal(resumeCommand({ ...gone, harness: "claude", logAvailable: false }), null);
  }

  // --- Logs that grow, stop mid-line, shrink, change, move and disappear ---
  {
    const log = put(claudeLog("live"), [typed("pelican one")]);
    assert.equal((await search("pelican")).results[0].matches_in_session, 1);
    assert.equal((await search("pelican")).index.logs_updated, 0, "nothing changed, nothing read");

    const next = JSON.stringify(typed("pelican two été"));
    const bytes = Buffer.from(next);
    const cut = bytes.indexOf(Buffer.from("é")) + 1; // inside a two-byte character
    appendFileSync(log, bytes.subarray(0, cut));
    assert.equal((await search("pelican")).results[0].matches_in_session, 1, "a half-written line waits");
    appendFileSync(log, bytes.subarray(cut));
    assert.equal((await search("pelican")).results[0].matches_in_session, 2, "whole, even before its newline");
    appendFileSync(log, `\n${JSON.stringify(typed("pelican three"))}\n`);
    assert.equal((await search("pelican")).results[0].matches_in_session, 3);
    assert.equal((await search("été")).count, 1);

    put(log, [typed("ostrich")]);
    assert.deepEqual([(await search("pelican")).count, (await search("ostrich")).count], [0, 1], "shortened log is read again");
    put(log, [typed("flamingo and a much longer message than before"), reply("flamingo again")]);
    assert.deepEqual([(await search("ostrich")).count, (await search("flamingo")).results[0].matches_in_session], [0, 2], "replaced by a longer log");
    const same = readFileSync(log, "utf8").replaceAll("flamingo", "cormoran");
    writeFileSync(log, same);
    utimesSync(log, new Date(NOW + 5000), new Date(NOW + 5000));
    assert.deepEqual([(await search("flamingo")).count, (await search("cormoran")).count], [0, 1], "same size, new content");

    const moved = claudeLog("live", join(TMP, "work", "elsewhere"));
    mkdirSync(dirname(moved), { recursive: true });
    renameSync(log, moved);
    const after = await search("cormoran");
    assert.deepEqual([after.count, after.results[0].matches_in_session, after.results[0].log_path.endsWith(join("elsewhere", "live.jsonl"))], [1, 2, true]);

    rmSync(moved);
    const deleted = (await search("cormoran")).results[0];
    assert.deepEqual([deleted.log_available, deleted.resume], [false, null], "still found, marked as not reopenable");
    assert.match(cli(["search", "cormoran"]).stdout, /log has been deleted/);
    assert.equal((await search("cormoran", { rebuild: true })).count, 0, "a rebuild forgets deleted logs");
  }

  // --- A log rewritten as a new file is read from the start, even if the old end is still in it ---
  {
    const tail = reply("z".repeat(1500));
    const log = put(claudeLog("rewritten"), [typed("condor"), tail]);
    assert.equal((await search("condor")).count, 1);
    put(`${log}.new`, [typed("kestre"), tail, typed("later")]);
    renameSync(`${log}.new`, log);
    assert.deepEqual([(await search("condor")).count, (await search("kestre")).count], [0, 1]);
  }

  // --- The sitrep prompt pasted into a real session does not hide it ---
  {
    put(claudeLog("pasted"), [typed("gannet start"), typed(`${SITREP_PROMPT_LEAD} for a developer`), typed("gannet later")]);
    assert.equal((await search("gannet")).results[0].matches_in_session, 2);
  }

  // --- Project names match whole words, and never the home folder ---
  {
    const rapid = join(TMP, "work", "rapid-tools");
    put(claudeLog("rapid", rapid), [typed("dunlin", 5, { cwd: rapid })]);
    const homeDir = join(HOME, "notes");
    put(claudeLog("in-home", homeDir), [typed("dunlin", 4, { cwd: homeDir })]);
    assert.deepEqual(await ids("dunlin", { project: "api" }), []);
    assert.deepEqual(await ids("dunlin", { project: "home" }), []);
    assert.deepEqual(await ids("dunlin", { project: "Rapid" }), ["rapid"]);
    assert.deepEqual(await ids("dunlin", { project: "rapid-tools" }), ["rapid"]);
    assert.deepEqual(await ids("dunlin", { project: "(" }), []);
  }

  // --- Archived Codex sessions, and a shell set to another Claude account ---
  {
    const from = join(HOME, ".codex", "sessions", "2026", "12", "01", `rollout-2026-12-01T10-00-00-${codexId}.jsonl`);
    const to = join(HOME, ".codex", "archived_sessions", `rollout-2026-12-01T10-00-00-${codexId}.jsonl`);
    mkdirSync(dirname(to), { recursive: true });
    renameSync(from, to);
    const archived = await search("move banner");
    assert.equal(archived.results[0].resume, `cd ${WORK} && codex unarchive ${codexId} && codex resume ${codexId}`);
    renameSync(to, from);
    const resume = async (dir) => (await search("cap refunds", { env: { CLAUDE_CONFIG_DIR: join(HOME, dir) } })).results[0].resume;
    assert.equal(await resume(".claude-work"), `cd ${WORK} && env -u CLAUDE_CONFIG_DIR claude --resume claude-refund`);
    assert.equal(await resume(".claude-personal"), `cd ${WORK} && claude --resume claude-refund`, "a shared projects folder needs nothing");
  }

  // --- A harness that does not name its session still leaves out the one asking ---
  {
    const res = await search("refunds banner", { askedBy: { harness: "codex", cwd: WORK } });
    assert.equal(res.excluded_session, codexId);
    assert.ok(!res.results.some((r) => r.session_id === codexId));
  }

  // --- Every ~/.claude* account, however it is named ---
  {
    put(claudeLog("claude-two", WORK, ".claude2"), [typed("sandpiper")]);
    assert.equal((await search("sandpiper")).results[0].resume, `cd ${WORK} && CLAUDE_CONFIG_DIR=${join(HOME, ".claude2")} claude --resume claude-two`);
  }

  // --- One long session does not crowd out the others ---
  {
    put(claudeLog("long"), Array.from({ length: 2500 }, (_, i) => typed(`magpie ${i}`)));
    put(claudeLog("short"), [typed("magpie seen once in a much longer message about other birds and other things entirely")]);
    const res = await search("magpie");
    assert.deepEqual(new Set(res.results.map((r) => r.session_id)), new Set(["long", "short"]));
    assert.equal(res.results.find((r) => r.session_id === "long").matches_in_session, 2500);
  }

  // --- An agy helper session indexed before its metadata was readable is dropped afterwards ---
  {
    const summaries = join(HOME, ".gemini", "antigravity-cli", "conversation_summaries.db");
    renameSync(summaries, `${summaries}.away`);
    removeSearchIndex(DB);
    assert.deepEqual(await ids("walruschild"), ["agy-child"]);
    renameSync(`${summaries}.away`, summaries);
    assert.deepEqual(await ids("walruschild"), []);
    assert.equal((await search("giraffe")).results[0].folder, WORK);
  }

  // --- Folders the user leaves out ---
  {
    // agy logs name no folder: until its database does, an exclusion list keeps them out.
    put(brain("agy-new", "transcript.jsonl"), agyRow("gecko plan"));
    assert.deepEqual(await ids("gecko"), ["agy-new"]);
    assert.deepEqual(await ids("gecko", { env: { X_HARNESS_SEARCH_EXCLUDE: "other" } }), []);
    const again = await search("gecko", { env: { X_HARNESS_SEARCH_EXCLUDE: "other" } });
    assert.deepEqual([again.count, again.index.logs_updated], [0, 0], "set aside once, not read on every search");
    {
      const db = await openSqliteFile(join(HOME, ".gemini", "antigravity-cli", "conversation_summaries.db"));
      db.run("INSERT INTO conversation_summaries VALUES (?, ?, 0, '')", "agy-new", JSON.stringify([pathToFileURL(WORK).href]));
      assert.deepEqual(await ids("gecko", { env: { X_HARNESS_SEARCH_EXCLUDE: "other" } }), ["agy-new"], "read once its folder is known");
      db.run("DELETE FROM conversation_summaries WHERE conversation_id = 'agy-new'");
      db.close();
    }
    assert.deepEqual(await ids("gecko"), ["agy-new"]);
    put(brain("agy-new", "transcript_full.jsonl"), agyRow("gecko plan"));
    assert.equal((await search("gecko")).results[0].matches_in_session, 1, "the full transcript replaces the short one");

    const secretLane = join(TMP, "work", "quiet-lane");
    put(claudeLog("quiet", secretLane), [typed("nightjar plan", 5, { cwd: secretLane })]);
    put(claudeLog("visitor"), [typed("starts elsewhere, nightjar"), typed("then moves in", 4, { cwd: join(secretLane, "src") })]);
    put(claudeLog("near", `${secretLane}-two`), [typed("nightjar neighbour", 3, { cwd: `${secretLane}-two` })]);
    assert.equal((await search("nightjar")).count, 3);
    for (const exclude of ["quiet-lane", "Quiet-Lane", secretLane, `${secretLane}/`]) {
      assert.deepEqual(await ids("nightjar", { env: { X_HARNESS_SEARCH_EXCLUDE: `${exclude}, other` } }), ["near"], exclude);
    }
    assert.ok(!readFileSync(DB).includes("nightjar plan"), "text already indexed is erased, not only hidden");
    assert.equal((await search("nightjar")).count, 3, "back when no longer excluded");

    const config = join(HOME, ".config", "x-harness", "config.json");
    put(config, JSON.stringify({ search: { exclude: ["quiet-lane"] } }));
    assert.deepEqual(await ids("nightjar"), ["near"]);
    assert.equal(JSON.parse(cli(["search", "--json", "nightjar"]).stdout).count, 1);
    removeSearchIndex(DB);
    assert.deepEqual(await ids("nightjar"), ["near"], "also on a first build");
    for (const broken of ["{ nope", JSON.stringify({ search: { exclude: "quiet-lane" } })]) {
      put(config, broken);
      await assert.rejects(search("nightjar"), /search\.exclude/, "an unreadable list stops the search");
    }
    rmSync(config);
  }

  // --- Pointing the index at another database must not touch it ---
  {
    const other = join(TMP, "data", "someone-elses.db");
    const db = await openSqliteFile(other);
    db.exec("CREATE TABLE messages (body TEXT); INSERT INTO messages VALUES ('precious')");
    db.close();
    await assert.rejects(search("x", { dbPath: other, rebuild: true }), /another database/);
    const check = await openSqliteFile(other);
    assert.equal(check.get("SELECT body FROM messages").body, "precious");
    check.close();
    const notes = put(join(TMP, "data", "notes.txt"), "my notes, ".repeat(500));
    await assert.rejects(search("x", { dbPath: notes }));
    assert.ok(readFileSync(notes, "utf8").startsWith("my notes, "));
  }

  // --- Forked sessions repeat messages; show each text once ---
  {
    put(claudeLog("fork-a"), [typed("toucan plan", 5)]);
    put(claudeLog("fork-b"), [typed("toucan plan", 5), typed("unrelated", 3)]);
    assert.equal((await search("toucan")).count, 1);
    put(claudeLog("same-words"), [typed("toucan plan", 2)]);
    assert.equal((await search("toucan")).count, 2, "the same words typed at another time are another session");
  }

  // --- Damaged, outdated or deleted index: built again on the next search ---
  {
    const expected = (await ids("refunds")).sort();
    removeSearchIndex(DB);
    assert.deepEqual((await ids("refunds")).sort(), expected);
    removeSearchIndex(DB);
    writeFileSync(DB, "this is not a database, ".repeat(400));
    assert.deepEqual((await ids("refunds")).sort(), expected);
    const db = await openSqliteFile(DB);
    db.exec("PRAGMA user_version = 1");
    db.close();
    assert.equal((await search("refunds")).index.logs_updated > 5, true, "an index from other rules is not reused");
  }

  // --- A time limit leaves a usable index that the next search finishes ---
  {
    removeSearchIndex(DB);
    const partial = await search("refunds", { maxMs: -1 });
    assert.deepEqual([partial.index.complete, partial.index.logs_updated], [false, 0]);
    assert.equal((await search("refunds")).index.complete, true);
  }

  // --- Two searches building the same index at once ---
  {
    for (let i = 0; i < 150; i++) put(claudeLog(`bulk-${i}`), [typed(`heron ${i}`), reply(`heron reply ${i}`)]);
    removeSearchIndex(DB);
    const run = () =>
      new Promise((done) => {
        const child = spawn(process.execPath, [BIN, "search", "--json", "--limit", "100", "heron"], { env, cwd: TMP });
        let out = "";
        let err = "";
        child.stdout.on("data", (d) => (out += d));
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => done({ code, out, err }));
      });
    for (const r of await Promise.all([run(), run(), run()])) {
      assert.equal(r.code, 0, r.err);
      assert.equal(JSON.parse(r.out).count, 100);
    }
    const db = await openSqliteFile(DB);
    const count = db.get("SELECT count(*) AS n FROM messages WHERE text LIKE 'heron%'").n;
    assert.equal(count, 300, "no message twice, none lost");
    db.exec("INSERT INTO messages_fts (messages_fts, rank) VALUES ('integrity-check', 1)");
    db.close();
  }

  // --- Command line and the JSON other tools read ---
  {
    const res = cli(["search", "--json", "--limit=1", "cap", "refunds"]);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.deepEqual(Object.keys(parsed), ["version", "query", "filters", "excluded_session", "count", "results", "index"]);
    assert.deepEqual(Object.keys(parsed.results[0]), [
      "harness", "session_id", "date", "role", "project", "folder", "start_folder", "text", "matches_in_session",
      "matched_all_words", "log_path", "log_available", "folder_exists", "resume",
    ]);
    assert.deepEqual(Object.keys(parsed.index), ["path", "complete", "logs_updated", "logs_pending", "update_ms", "sessions", "messages"]);
    assert.equal(parsed.query, "cap refunds");
    assert.match(cli(["search", "cap refunds"]).stdout, /claude --resume claude-refund/);
    assert.equal(JSON.parse(cli(["search", "--json", "cap refunds"], { CLAUDE_CODE_SESSION_ID: "claude-refund" }).stdout).results.some((r) => r.session_id === "claude-refund"), false);
    for (const bad of [[], ["--nope", "x"], ["--days", "soon", "x"], ["--harness", "vim", "x"], ["--limit", "0", "x"], ["x", "--project"]]) {
      const r = cli(["search", ...bad]);
      assert.equal(r.status, 2, bad.join(" "));
      assert.equal(r.stdout, "");
    }
    assert.equal(parseSearchArgs(["--", "--days"]).query, "--days");
    put(claudeLog("escape"), [typed("ibis \x1b]0;pwned\x07\x1b[31mred")]);
    assert.ok(!cli(["search", "ibis"]).stdout.includes("\x1b"), "log text cannot send terminal codes");
  }

  // --- MCP tool, through the same dispatcher the server uses ---
  {
    assert.deepEqual(ALL_TOOLS.find((t) => t.name === "session_search").inputSchema.properties.harness.enum, SEARCH_HARNESSES);
    const ok = cli(["call", "session_search", JSON.stringify({ query: "cap refunds", limit: 1, project: "acme-shop" })]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(JSON.parse(ok.stdout).results[0].session_id, "claude-refund");
    const bad = cli(["call", "session_search", JSON.stringify({ query: "x", days: "soon" })]);
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /--days must be/);

    // A failure after progress lines still reports the failure. The stub stands in for `node`.
    if (process.platform !== "win32") {
      const { createToolDispatcher } = await import("../src/mcp-server.mjs");
      const stub = join(TMP, "slow-node");
      writeFileSync(stub, "#!/bin/sh\necho 'Reading session logs: 12% (1 of 9 logs, 2s)' >&2\necho 'Search failed: disk is full' >&2\nexit 1\n");
      chmodSync(stub, 0o755);
      const call = createToolDispatcher(null, { touchSelf() {}, whoami: () => ({ harness: "codex" }) });
      const node = process.execPath;
      process.execPath = stub;
      try {
        await assert.rejects(call("session_search", { query: "x" }), { message: "Search failed: disk is full" });
      } finally {
        process.execPath = node;
      }
    }
  }

  // --- /confused uses the same parser ---
  {
    const recent = join(ROOT, "skills", "confused", "scripts", "recent.mjs");
    const out = spawnSync(process.execPath, [recent, "--cwd", WORK, "--limit", "500"], { encoding: "utf8", env });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /USER: why did we cap refunds at \$100\?/);
    assert.match(out.stdout, /AGENT: Because the fraud review/);
    assert.match(out.stdout, /codex session 00000000/);
    assert.doesNotMatch(out.stdout, /walrusguardian|walrusmeta|walrustool/);
  }

  // --- The installed copy of /confused finds its parser ---
  {
    const { installSkills } = await import("../src/cli.mjs");
    const skillHome = join(TMP, "skill-home");
    mkdirSync(join(skillHome, ".claude"), { recursive: true });
    installSkills({ home: skillHome });
    const installed = join(skillHome, ".agents", "skills", "confused", "scripts", "recent.mjs");
    const out = spawnSync(process.execPath, [installed, "--cwd", WORK, "--limit", "500"], { encoding: "utf8", env });
    assert.equal(out.status, 0, out.stderr);
    assert.match(out.stdout, /why did we cap refunds/);
  }

  // --- `uninstall --purge` removes the index too ---
  {
    const purgeHome = join(TMP, "purge-home");
    mkdirSync(purgeHome);
    const copy = join(TMP, "purge.db");
    writeFileSync(copy, "x");
    const r = cli(["uninstall", "--purge"], { HOME: purgeHome, X_HARNESS_SEARCH_DB: copy, X_HARNESS_DB: join(TMP, "purge-state.db") });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(existsSync(copy), false);
  }

  // --- `--help` never runs the command ---
  if (process.platform !== "win32") {
    const stubs = join(TMP, "stubs");
    const ran = join(TMP, "ran");
    mkdirSync(stubs);
    for (const name of ["claude", "tmux", "codex", "agy"]) {
      writeFileSync(join(stubs, name), `#!/bin/sh\necho ${name} >> '${ran}'\n`);
      chmodSync(join(stubs, name), 0o755);
    }
    const PATH = `${stubs}${delimiter}/usr/bin${delimiter}/bin`;
    const emptyHome = join(TMP, "empty-home");
    mkdirSync(join(emptyHome, ".claude"), { recursive: true });
    for (const args of [["launch", "--help"], ["launch", "-h", "--no-tmux"], ["init", "--help"], ["uninstall", "--help"], ["serve", "--help"], ["triage", "--help"], ["handoff", "path", "--rotate", "--help"]]) {
      const r = cli(args, { PATH, HOME: emptyHome });
      assert.equal(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
      assert.match(r.stdout, /Everyday commands:/, args.join(" "));
    }
    assert.equal(existsSync(ran), false, "no session was opened");
    assert.equal(existsSync(join(emptyHome, ".agents")), false, "nothing was installed");
    assert.match(cli(["search", "--help"]).stdout, /Usage: x-harness search/);
    assert.match(cli(["update", "--help"]).stdout, /Usage: x-harness update/);
  }

  console.log(`SEARCH TESTS PASSED on ${typeof globalThis.Bun !== "undefined" ? "Bun" : "Node"} (${process.version})`);
} finally {
  rmSync(TMP, { recursive: true, force: true });
}
