/**
 * Credential checks shared by the plugins (ADR 0016, point 2). Two jobs, two sets of rules:
 *
 * - **Blanking** (`blankTokens`, `blankSecrets`): the worker's rules for a failed command's output, moved here unchanged. They
 *   blank generously, because that text is only there for a person to read and hiding too much costs nothing. So they also blank
 *   things that are not secrets: a git SHA, a UUID, a path or URL with a run of 32 or more letters, digits, `/`, `-` or `_`, and
 *   the word after "Basic" or "Bearer" ("Basic tests passed" becomes "[blanked] passed").
 * - **Finding** (`findSecrets`, `looksLikeCredential`): whether text holds something credential-shaped, and which kind, for a
 *   caller that refuses the whole text on a hit (the memory plugin refuses a record; it never blanks and keeps the rest). Refusing
 *   is costly, so these rules are narrower: ordinary prose, git SHAs, UUIDs, file paths and URLs without a password are not hits.
 *   They report kinds only, never the matched text, so a refusal can be logged without leaking what it refused.
 */

/** What a blanked credential is replaced with. */
export const BLANK = '[blanked]';

/**
 * The shortest value blanked by its exact text. A secret a run was handed (a `passEnv` value, a Claude login) is blanked
 * wherever it shows, whatever its shape, but a value of 1 to 5 characters ("1", "true", "prod") would blank that text all through
 * the output and leave nothing readable. Real credentials are longer than that; a shorter one is no secret worth hiding.
 */
export const MIN_SECRET_CHARS = 6;

/**
 * Anything shaped like a credential: known token prefixes, an Authorization header, and any unbroken run of 32 or more token
 * characters (a key, a hash, a base64 blob). After the word `token` only a value that looks like one is blanked (8 or more token
 * characters, at least one a digit), so a plain error such as "Unexpected token } in JSON" or "Unexpected token 'export'" stays
 * readable. Kept private: a shared regex with the `g` flag carries `lastIndex` from one caller to the next.
 */
const TOKEN_SHAPED =
  /\b(?:sk-ant-[\w-]+|gh[pousr]_\w+|github_pat_\w+|xox[abpr]-[\w-]+)|\b(?:bearer|basic)\s+\S+|\btoken\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}|[A-Za-z0-9_+/=-]{32,}/gi;

/** `text` with everything token-shaped (see TOKEN_SHAPED) replaced by BLANK. */
export function blankTokens(text: string): string {
  return text.replace(TOKEN_SHAPED, BLANK);
}

/** `text` with every secret in it blanked, the longest first so a secret that holds another is blanked whole. Values shorter than MIN_SECRET_CHARS are left alone. */
export function blankSecrets(text: string, secrets: readonly string[]): string {
  let t = text;
  for (const v of [...secrets].filter((v) => v.length >= MIN_SECRET_CHARS).sort((a, b) => b.length - a.length)) t = t.split(v).join(BLANK);
  return t;
}

/** The kinds `findSecrets` reports, in the order it checks them. */
export const SECRET_KINDS = [
  'private-key',
  'anthropic-key',
  'openai-style-key',
  'stripe-key',
  'github-token',
  'slack-token',
  'aws-access-key-id',
  'google-api-key',
  'jwt',
  'auth-header',
  'token-value',
  'url-credentials',
  'secret-assignment',
  'random-string',
] as const;

export type SecretKind = (typeof SECRET_KINDS)[number];

const has = (re: RegExp) => (s: string) => re.test(s);
const lower = has(/[a-z]/);
const upper = has(/[A-Z]/);
const digit = has(/\d/);
const letter = has(/[A-Za-z]/);
const HEX = /^[0-9a-f]+$/i;

/** After "Bearer" or "Basic": a value with a digit, base64 padding, or mixed case at 12 or more characters. Not "Basic tests". */
const headerValue = (v: string) => digit(v) || v.endsWith('=') || (v.length >= 12 && lower(v) && upper(v));

/**
 * After `password=`, `API_KEY: ` and the like: a value with a letter and a digit, or mixed case at 16 or more characters. A
 * reference to where the value lives (`$VAR`, `${VAR}`, `<your key>`, `process.env.X`) is not the value.
 */
const assignedValue = (v: string) =>
  !/^(?:[$<{%(]|process\.env\b|os\.environ\b|env\.)/i.test(v) && ((letter(v) && digit(v)) || (v.length >= 16 && lower(v) && upper(v)));

/**
 * A run of token characters that looks random rather than like a word, a path or an id. The run is cut at `/` (path parts) and
 * then at `-` and `_` (words in a name); a piece is a hit when it is
 * - hex of 32 or more characters, except 40 and 64 (a git SHA-1 or SHA-256 object id), or
 * - 20 or more characters mixing lower case, upper case and digits (base64, most API keys), or
 * - 32 or more characters with a letter and at least four digits (a lower-case or upper-case key).
 * So a UUID (hex pieces of 8, 4 and 12), a kebab-case branch name and a camelCase name without digits are not hits. A 32-hex
 * string with no dashes (an MD5, a UUID written without them) and a long base64 blob such as an npm integrity hash are hits.
 */
function randomLooking(run: string): boolean {
  for (const part of run.split('/')) {
    for (const piece of part.split(/[-_]+/)) {
      const n = piece.length;
      if (n < 20) continue;
      if (HEX.test(piece) && letter(piece) && digit(piece)) {
        if (n >= 32 && n !== 40 && n !== 64) return true;
        continue;
      }
      if (lower(piece) && upper(piece) && digit(piece)) return true;
      if (n >= 32 && letter(piece) && (piece.match(/\d/g)?.length ?? 0) >= 4) return true;
    }
  }
  return false;
}

/*
 * Every pattern below must run in time linear in the text: the memory plugin calls findSecrets on every write, and a regex that
 * backtracks over the rest of the text from each start position freezes the event loop (a 1 MB run of "a." took 242 s, review
 * of #136). The rules that keep it linear:
 * - an unbounded run follows a fixed prefix (`sk-`, `eyJ`, a keyword) and either succeeds or fails within a bounded number of
 *   characters, never by scanning to the end and backing off;
 * - no unbounded lookahead (check the value in `ok` instead);
 * - where a run can hold its own prefix ("eyJ-eyJ-..."), a lookbehind lets only the first one start a match;
 * - a part that must be found before a delimiter is bounded (the URL scheme, user and password), and the cheap literal goes first.
 * The timing test in test/secret-scan.test.ts holds every rule to this on 1 MB of each shape that broke one.
 */

interface Rule {
  kind: SecretKind;
  re: RegExp;
  /** Called with the match (whole match, or group 1 when present); the match counts only when it returns true. */
  ok?: (value: string) => boolean;
}

const RULES: readonly Rule[] = [
  { kind: 'private-key', re: /-----BEGIN (?:[A-Z0-9]{1,16} ){0,4}PRIVATE KEY(?: BLOCK)?-----/g },
  { kind: 'anthropic-key', re: /\bsk-ant-[\w-]{16,}/gi },
  { kind: 'openai-style-key', re: /\bsk-(?!ant-)[\w-]{20,}/g, ok: digit },
  { kind: 'stripe-key', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g },
  { kind: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,})/gi },
  { kind: 'slack-token', re: /\bxox[abeprs]-[\w-]{10,}/gi },
  { kind: 'aws-access-key-id', re: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { kind: 'google-api-key', re: /\bAIza[\w-]{35}(?![\w-])/g },
  // Known limit: the lookbehind keeps it linear, but it also means a JWT right after a dash or word character ("x-eyJ...") is
  // not reported as `jwt`. A real token there is usually still a `random-string` hit, since its parts mix case and digits.
  { kind: 'jwt', re: /(?<![\w-])eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g },
  { kind: 'auth-header', re: /\b(?:bearer|basic)\s+([\w.~+/-]{8,}=*)/gi, ok: headerValue },
  { kind: 'token-value', re: /\btoken\s+(?=[\w.~+/=-]*\d)[\w.~+/=-]{8,}/gi },
  // Known limit: the scheme is bounded to 32 characters to keep the scan linear, so a URL whose scheme is longer than that
  // is not matched. Real schemes are far shorter.
  { kind: 'url-credentials', re: /:\/\/(?<=\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/:@]{1,256}:[^\s/@]{1,256}@/gi },
  {
    kind: 'secret-assignment',
    re: /(?<![A-Za-z0-9])(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["']?([^\s"'`&,;]{8,})/gi,
    ok: assignedValue,
  },
  { kind: 'random-string', re: /[A-Za-z0-9_+/=-]{20,}/g, ok: randomLooking },
];

/**
 * The kinds of credential-shaped text in `text`, each once, in SECRET_KINDS order. Empty when there is none. Never returns or
 * logs the matched text. See the file comment for how these rules differ from the blanking ones.
 */
export function findSecrets(text: string): SecretKind[] {
  const found: SecretKind[] = [];
  for (const { kind, re, ok } of RULES) {
    for (const m of text.matchAll(re)) {
      if (!ok || ok(m[1] ?? m[0])) {
        found.push(kind);
        break;
      }
    }
  }
  return found;
}

/**
 * The places in `text` where `rule` matches, each as the whole lines it is on. A match alone can be the start of a secret only (a value is
 * read up to a comma, a private key is known by its header), so a private key runs on to its END line, or to the end of the text when it
 * has none. Linear: a match inside the last place found is that place again, so no line is read twice.
 */
function places({ kind, re, ok }: Rule, text: string): string[] {
  const out: string[] = [];
  let end = -1;
  let keyEnd = -1;
  for (const m of text.matchAll(re)) {
    if (ok && !ok(m[1] ?? m[0])) continue;
    let last = m.index + m[0].length;
    if (kind === 'private-key') {
      // Kept between headers, so many of them before one END line are not each a search of their own.
      if (keyEnd < last) keyEnd = text.indexOf('-----END ', last);
      if (keyEnd === -1) keyEnd = text.length;
      last = keyEnd;
    }
    if (last <= end) continue;
    const nl = text.indexOf('\n', last);
    end = nl === -1 ? text.length : nl;
    out.push(text.slice(text.lastIndexOf('\n', m.index) + 1, end));
  }
  return out;
}

/**
 * `findSecrets` for text that replaces older text: the returned function gives the kinds found on lines that are in none of `old`. The
 * whole lines must be the same, so an old name with a new value, and a value with a new end, are new. Like findSecrets it gives kinds only.
 */
export function newSecretsFinder(old: readonly string[]): (text: string) => SecretKind[] {
  const had = new Map(RULES.map((rule) => [rule.kind, new Set(old.flatMap((text) => places(rule, text)))]));
  return (text) => RULES.filter((rule) => places(rule, text).some((p) => !had.get(rule.kind)!.has(p))).map((rule) => rule.kind);
}

/** True when `text` holds anything `findSecrets` would report. */
export function looksLikeCredential(text: string): boolean {
  return findSecrets(text).length > 0;
}

export { CANARY_MARKER, HIDDEN_FIELD, MAX_FIELD_DEPTH, MAX_HITS, MIN_SCREEN_CHARS, ROOT_FIELD, SCREEN_KINDS, UNCHECKED_TEXT, blankOutput, canaryKindsIn, mapStrings, screen, withNewShapes } from './screen.ts';
export type { BlankOptions, BlankResult, ScreenEncoding, ScreenHit, ScreenKind, ScreenOptions, ScreenResult } from './screen.ts';
export { GATEWAY_RESULT_FIELDS, GITHUB_DOOR_FIELDS, MAX_NOTE_FIELDS, STAGE_RESULT_FIELDS, UNCHECKED_NOTE, mergeNotes, noteOf, parseScreenNote, refusalError, refusalsOf, screenLine } from './note.ts';
export type { ScreenNote } from './note.ts';
