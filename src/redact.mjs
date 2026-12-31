/**
 * Strips secrets out of transcript text before it is written to the search index. It errs toward
 * removing too much: a lost word costs one search hit, a kept key sits in a second file on disk.
 */

const MASK = "[redacted]";

// Bump when a rule changes, so indexes built with the older rules are rebuilt.
export const REDACT_VERSION = 1;

const KNOWN_TOKENS = [
  /\bsk-(?:ant|proj|lf|or|svcacct|admin)?-?[A-Za-z0-9_-]{16,}/g, // Anthropic, OpenAI, Langfuse, OpenRouter
  /\bpk-lf-[A-Za-z0-9-]{8,}/g,
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}/g, // Stripe, Clerk
  /\bwhsec_[A-Za-z0-9+/=]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bglpat-[A-Za-z0-9_-]{12,}/g,
  /\bxox[a-z]-[A-Za-z0-9-]{8,}/g,
  /\bxapp-[A-Za-z0-9-]{8,}/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\bya29\.[A-Za-z0-9_-]{16,}/g,
  /\bGOCSPX-[A-Za-z0-9_-]{16,}/g,
  /\bgsk_[A-Za-z0-9]{16,}/g,
  /\bph[a-z]_[A-Za-z0-9]{20,}/g, // PostHog
  /\blin_(?:api|oauth)_[A-Za-z0-9]{16,}/g,
  /\b(?:npm|hf|dop_v1|shpat|shpss|ntn|secret|re)_[A-Za-z0-9]{20,}/g,
  /\bfigd_[A-Za-z0-9_-]{20,}/g,
  /\btvly-[A-Za-z0-9-]{16,}/g,
  /\bfc-[0-9a-f]{24,}/g,
  /\bpypi-[A-Za-z0-9_-]{16,}/g,
  /\bSG\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g,
  /\bAGE-SECRET-KEY-[A-Z0-9]{20,}/g,
  /\b(?:p\.)?eyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){0,4}/g, // JWTs and Tinybird tokens
];

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:[\s\S]*?-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|[\s\S]*)/g;
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/"'`]{0,200}):[^\s"'`]{1,400}@/gi;
const WEBHOOK = /\b(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/)[^\s"'`)>]+/gi;
const URL_PARAM = /([?&](?:[a-z_-]{0,30}(?:token|key|secret|signature|password)|sig|auth|code|x-amz-credential)=)[^&\s"'`#)>]{6,}/gi;
const AUTH_HEADER = /\b(authorization["']?\s{0,3}[:=]\s{0,3}["'`]?(?:(?:bearer|basic|token|apikey)\s+)?)[^\s"'`,]{6,}/gi;
const BEARER = /\b(bearer\s+)(?=[^\s"'`]*\d)[A-Za-z0-9._~+/=-]{12,}/gi;
const COOKIE = /\b((?:set-)?cookie["']?\s{0,3}:\s{0,3})[^\n=]{1,80}=[^\n]+/gi;
const CLI_FLAG = /(\s--?(?:[a-z]+-)?(?:password|passwd|pass|pw|token|secret|api-?key)(?:=|\s+))(?!-)("[^"\n]{4,300}"|'[^'\n]{4,300}'|[^\s"'`]{4,})/gi;
const CURL_USER = /(\s(?:-u|--user)[\s=]{1,3}["']?[^\s:"'/]{1,100}:)[^\s"'`]{3,}/g;
const SSHPASS = /(\bsshpass\s+-p\s*)\S+/g;
// Covers `password: x`, `"password": "x"`, escaped JSON, `**Password:** x`, `| password | x |` and
// `password -> x`. No word boundary in front, so the tail of `FOO_DB_PASSWORD=` matches too.
const JOINER = String.raw`["'\`*_\\\]]{0,4}\s{0,3}(?::=|:|=>|->|=|\|)`;
const FILLER = String.raw`[\s*_"'\`\\([]{0,6}`;
const QUOTED = String.raw`\s{0,3}\\?(?:"[^"\n]{3,500}"|'[^'\n]{3,500}'|\`[^\`\n]{3,500}\`)`;
// After a password word, everything up to the next space goes: passwords contain , ; and brackets.
const PASSWORD = new RegExp(
  String.raw`((?:password|passwd|passphrase|passcode|pwd)s?[A-Za-z0-9_-]{0,30}${JOINER})(${QUOTED}|${FILLER}[^\s"'\`]{3,})`,
  "gi",
);
const SECRET = new RegExp(
  String.raw`((?:secret|token|(?<![A-Za-z])pass(?![A-Za-z])|(?:api|access|private|signing|encryption|auth)[ _-]?key|credential)s?[A-Za-z0-9_-]{0,30}${JOINER})(${QUOTED}|${FILLER}[^\s"'\`,;)}\]]{4,})`,
  "gi",
);
const ENV_ASSIGNMENT = /\b([A-Z][A-Z0-9_]{0,60}_(?:KEY|PASS|PW|DSN|AUTH|SALT)\s{0,2}=)(\s{0,2}(?:"[^"\n]{4,500}"|'[^'\n]{4,500}'|[^\s"'`]{4,}))/g;
const ENV_THEN_VALUE = /\b((?:[A-Z0-9]{1,30}_){0,6}(?:TOKEN|SECRET|PASSWORD|KEY)[ \t]+)(?=[^\s]*\d)(?=[^\s]*[A-Za-z])[A-Za-z0-9+/_=.!@#$%^&*-]{8,}/g;
const PROSE =
  /\b((?:password|passphrase|passcode|secret|token|(?:api|access|secret) key|pin)(?:'s|’s)?(?: for [^\s]{1,40})?\s+(?:(?:is|was|to):?\s+)?)(?:(["'`])([^"'`\n]{4,200})\2|([^\s"'`]{4,200}))/gi;
const LOGIN_PAIR = /\b((?:login|log-in|creds?|credentials|user(?:name)?\s?\/\s?pass(?:word)?)\s{0,2}[:=]\s{0,3}[^\s/|]{1,80}\s{0,2}[/|:]\s{0,2})[^\s/|]{4,}/gi;
const SEED_PHRASE = /\b((?:seed|recovery|mnemonic|backup)[ _-]?(?:phrase|words|codes?)[^\n:=]{0,30}[:=]\s{0,3})[^\n]{4,}/gi;
const MYSQL = /(\bmysql(?:dump|admin)?\b[^\n]{0,120}?\s-p)[^\s"'`]{3,}/g;
const LONG_RUN = /[A-Za-z0-9+/_=-]{24,}/g;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Values that stand for a secret and are not one: ${DB_PASSWORD}, <your-key>, process.env.X, null.
const PLACEHOLDER =
  /^(?:\$\{[^}]*\}?|\$\(.*|\$[A-Z_][A-Z0-9_]*|<[a-z _.-]+>?|<[A-Z _.-]+>?|\{\{?[a-zA-Z_. ]+\}?\}?|%[A-Z_]+%|(?:process\.env|import\.meta|env|os\.environ)[.[].*|undefined|[Nn]ull|NULL|[Nn]one|[Tt]rue|[Ff]alse|TRUE|FALSE|string|number|boolean|\[?(?:redacted|REDACTED)\]?|\*{3,}|\.{3}|…)[.,;:)}\]|]*$/;

const unwrap = (value) => value.replace(/^[\s*_"'`\\([]+/, "").replace(/[\\"'`]+$/, "");
const isPlaceholder = (value) => PLACEHOLDER.test(unwrap(value)) || value.includes(MASK);

function maskSecret(whole, lead, value) {
  if (isPlaceholder(value)) return whole;
  const bare = unwrap(value);
  // "max_tokens: 4096", "token: missing" and a table cell with a plain word are not secrets.
  if (/^[\d.,_]+[kKmM]?$/.test(bare) && (/tokens["'`\s]*[:=|]$/i.test(lead) || bare.length < 8)) return whole;
  if (!lead.endsWith("=") && !/["'`]/.test(value) && /^[A-Za-z.]{1,15}$/.test(bare)) return whole;
  if (/(?:\||->)$/.test(lead) && !(/\d/.test(bare) && /[A-Za-z]/.test(bare))) return whole;
  return `${lead} ${MASK}`;
}

const letterClass = (c) => (c >= "0" && c <= "9" ? 0 : c >= "a" && c <= "z" ? 1 : 2);

/** Random keys jump between digits, lower and upper case far more often than words or paths do. */
function looksRandom(run) {
  if (UUID.test(run)) return false;
  if (/^[0-9a-f]+$/i.test(run)) return run.length > 40; // keep git SHAs and trace ids searchable
  for (const part of run.split(/[/_=+-]+/)) {
    if (part.length < 20) continue;
    if (/^[0-9a-f]+$/i.test(part)) {
      if (part.length > 40) return true;
      continue;
    }
    let jumps = 0;
    for (let i = 1; i < part.length; i++) if (letterClass(part[i]) !== letterClass(part[i - 1])) jumps++;
    if (/\d/.test(part) && /[A-Za-z]/.test(part) && jumps / part.length >= 0.28) return true;
  }
  // Keys whose own alphabet includes + / - _ get cut into short parts above; judge them whole.
  const solid = run.replace(/[/_=+-]/g, "");
  if (solid.length < 32 || !/\d/.test(solid) || !/[a-z]/.test(solid) || !/[A-Z]/.test(solid)) return false;
  let jumps = 0;
  for (let i = 1; i < solid.length; i++) if (letterClass(solid[i]) !== letterClass(solid[i - 1])) jumps++;
  return jumps / solid.length >= 0.42;
}

/** Masks only the random part of a path, so the rest of a link or file name stays searchable. */
function maskRandom(run) {
  if (!looksRandom(run)) return run;
  let kept = "";
  const parts = run.split("/").map((part) => {
    if (/^session_[A-Za-z0-9]{20,30}$/.test(part)) return part; // a claude.ai session link
    if (part.length >= 20 && looksRandom(part)) return MASK;
    kept += part;
    return part;
  });
  // Base64 can contain slashes: if what is left still looks random, it was one key, not a path.
  return looksRandom(kept) ? MASK : parts.join("/");
}

export function redactSecrets(input) {
  let text = String(input ?? "");
  if (text.includes("PRIVATE KEY")) text = text.replace(PRIVATE_KEY, MASK);
  if (text.includes("://")) text = text.replace(URL_PASSWORD, `$1:${MASK}@`);
  text = text.replace(WEBHOOK, `$1${MASK}`).replace(URL_PARAM, `$1${MASK}`);
  for (const re of KNOWN_TOKENS) text = text.replace(re, MASK);
  return text
    .replace(AUTH_HEADER, (all, lead) => (all.endsWith(MASK) ? all : lead + MASK))
    .replace(BEARER, `$1${MASK}`)
    .replace(COOKIE, `$1${MASK}`)
    .replace(CLI_FLAG, (all, lead, value) => (isPlaceholder(value) ? all : lead + MASK))
    .replace(CURL_USER, `$1${MASK}`)
    .replace(SSHPASS, `$1${MASK}`)
    .replace(MYSQL, `$1${MASK}`)
    .replace(SEED_PHRASE, `$1${MASK}`)
    .replace(LOGIN_PAIR, `$1${MASK}`)
    .replace(PASSWORD, (all, lead, value) => (isPlaceholder(value) ? all : `${lead} ${MASK}`))
    .replace(SECRET, maskSecret)
    .replace(ENV_ASSIGNMENT, (all, lead, value) => (isPlaceholder(value) ? all : lead + MASK))
    .replace(ENV_THEN_VALUE, `$1${MASK}`)
    .replace(PROSE, (all, lead, quote, quoted, value = quoted) =>
      !isPlaceholder(value) && (quote || (/\d/.test(value) && /[A-Za-z]/.test(value)) || /[!@#$%^&*+=]/.test(value))
        ? lead + MASK
        : all,
    )
    .replace(LONG_RUN, maskRandom);
}
