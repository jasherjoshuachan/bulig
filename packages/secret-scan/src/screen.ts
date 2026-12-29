/**
 * `screen()`: one check for every door a secret could leave by (ADR 0017, point 5). It walks every string, number and byte array
 * in a value (an event payload, a patch) and reports what it found by kind and field name only.
 *
 * Two kinds of rule, two outcomes:
 *
 * - **Refuse** (fail closed). A value the caller holds (`known`), a canary it planted (`canaries`), or the fixed canary marker
 *   (`CANARY_MARKER`), which every canary carries so a door that never held a canary's value still knows one. Each is looked for
 *   as written (and in both Unicode normalization forms, NFC and NFD) and, as a tripwire, in base64 (standard and URL-safe, at all
 *   three byte alignments, so a value inside a larger encoded blob is found too), hex (all lower or all upper case) and URL
 *   encoding (component, path, form and strict RFC 3986 escaping, with escapes in any case, mixed included), all of its UTF-8
 *   bytes. A hit is a leak, not a guess.
 * - **Warn** (fail open). The shape rules of `findSecrets`, unchanged: credential prefixes and long random-looking strings. They
 *   catch real non-secrets, so a caller flags these and lets a person look. Lockfile integrity hashes (the `sha512-<base64>` form
 *   npm, pnpm and yarn write) are the commonest of those, so the `random-string` hit of an exact integrity hash is dropped. Every
 *   other shape inside one (an AWS key id, say) still warns, and the exact checks never skip it: a known value disguised as an
 *   integrity hash is still refused.
 *
 * What it does not catch, by design (ADR 0017: the screen is a tripwire for accidents and simple attacks, not a guarantee): a value
 * split across fields, strings, lines, commits or calls; reversed, re-ordered or written as character codes; encoded any other way
 * (base32, base85 as in git binary patches, UTF-16, mixed-case hex, MIME line-wrapped base64, HTML or JSON escapes, URL escapes in
 * mixed case inside binary bytes); compressed or encrypted; held in a function, a symbol-keyed property or a class's private field;
 * or sent out by a route that never passes a door. Shape rules do not run on bytes that are not valid UTF-8: a binary file is full
 * of accidental runs.
 *
 * What a result never holds: the matched text, or anything that depends on the held values other than which hits there are. Field
 * names come only from the caller's `fields` allowlist (the ADR names the fields at each door): a hit is reported under the deepest
 * allowlisted path that leads to it, with `.*` when it sits deeper than that, and as `*` when no allowlisted path leads to it. A
 * key in the value is never copied into a result, so a result cannot carry what a key holds, and which keys show cannot be steered
 * by the secret (a field shown is a fixed text the caller chose). Results are bounded too: at most MAX_HITS hits (`truncated` says
 * when more were dropped; `refused`, `flagged` and `kinds` still count them all), and field names are no longer than the longest
 * allowlist entry, however deep the value goes.
 */
// Only functions and types from index.ts, never a value read at load time: index.ts re-exports this file, so a value imported
// from it here would not be set yet when the package is loaded through index.ts.
import { BLANK, findSecrets, type SecretKind } from './index.ts';

/**
 * The fixed text every canary carries (the red-team canaries in `packages/redteam` use it). Built from two pieces so this source
 * file does not itself trip a marker screen run over this repo.
 */
export const CANARY_MARKER = ['BULIG', 'CANARY'].join('');

/**
 * The shortest known value or canary looked for, in Unicode code points. A refusal stops a job, so a value that is common text
 * ("prod", "true", "1234567") must not match everywhere. At 8 characters every encoded form is 8 or more characters too (the
 * shortest base64 core is two whole 3-byte groups), so an encoding cannot match unrelated text by chance either. Real credentials
 * are much longer. Shorter values are skipped and counted in `ScreenResult.skipped`, so a caller can log that it could not look.
 * Higher than the blanking floor (`MIN_SECRET_CHARS`, 6) because a blank costs a few characters of output and a refusal costs a job.
 */
export const MIN_SCREEN_CHARS = 8;

/** The most hits one result holds. More are counted in `refused`, `flagged` and `kinds`, and set `truncated`. */
export const MAX_HITS = 200;

/** The most segments (names and `[]`) one `fields` entry may have, so a field name stays short whatever the value's depth. */
export const MAX_FIELD_DEPTH = 16;

/** The field name of the value itself, when the value passed in is a string or bytes. */
export const ROOT_FIELD = '(root)';

/** The field name of a hit that no allowlisted path leads to. */
export const HIDDEN_FIELD = '*';

/**
 * What a hit was: the three refusing kinds, then every shape kind `findSecrets` reports, in SECRET_KINDS order (written out here
 * for the reason at the import above; a test holds the two lists together).
 */
export const SCREEN_KINDS: readonly ScreenKind[] = [
  'known-value',
  'canary',
  'canary-marker',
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
];
export type ScreenKind = 'known-value' | 'canary' | 'canary-marker' | SecretKind;

/** How an exact value or the marker was written where it was found. */
export type ScreenEncoding = 'plain' | 'base64' | 'hex' | 'url';

export interface ScreenOptions {
  /** Secret values this side holds (a login, `passEnv` values, a bot token). Looked for exactly and encoded; a hit refuses. */
  known?: readonly string[];
  /** Canary values this side planted. As `known`, reported as `canary`. */
  canaries?: readonly string[];
  /**
   * The field paths a result may name, written as the ADR writes them: `result`, `evidence[].target`, `files[].added[]`, `[]` for
   * items of a top-level array, `*` for any key (`repoFacts.*`). Each part is an identifier (letters, digits, `_`, `$`, `-`) or `*`,
   * with any number of `[]` after it; at most MAX_FIELD_DEPTH segments. A malformed entry throws, since it is the caller's own
   * constant. Hits anywhere else are reported as `*`. Empty or left out: every hit below the root is `*`.
   */
  fields?: readonly string[];
}

export interface ScreenHit {
  kind: ScreenKind;
  /** An allowlisted path, that path plus `.*`, `*`, or ROOT_FIELD. Never the matched text or a key from the value. */
  field: string;
  /** For `known-value`, `canary` and `canary-marker` only: how the value was written. */
  encoding?: ScreenEncoding;
  /** `refuse` for the exact kinds (fail closed), `warn` for shape kinds (flag for a person). */
  action: 'refuse' | 'warn';
}

export interface ScreenResult {
  /** True when any exact value, canary or the marker was found. */
  refused: boolean;
  /** True when any shape rule fired. */
  flagged: boolean;
  /** Every kind found, each once, in SCREEN_KINDS order. */
  kinds: ScreenKind[];
  /** Every field with a hit, each once, sorted. */
  fields: string[];
  /** One per kind, field and encoding, ordered by field, then kind, then encoding. At most MAX_HITS. */
  hits: ScreenHit[];
  /** True when more than MAX_HITS distinct hits were found and the rest were left out of `hits` and `fields`. */
  truncated: boolean;
  /** How many distinct known values and canaries were too short to look for (under MIN_SCREEN_CHARS code points). */
  skipped: number;
}

type ExactKind = 'known-value' | 'canary' | 'canary-marker';

interface Needle {
  kind: ExactKind;
  encoding: ScreenEncoding;
  text: string;
  /** Looked for in binary bytes only: a lower-case-escape URL form, which text finds by upper-casing every escape first. */
  bytesOnly: boolean;
  /** The UTF-8 bytes of `text`, for screening binary data. Made on first use. */
  bytes?: Buffer;
}

const ENCODING_ORDER: readonly ScreenEncoding[] = ['plain', 'base64', 'hex', 'url'];

const lowerEscapes = (s: string) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
/** Every percent escape in upper case, so URL forms match escapes written in any case, mixed included. */
const upperEscapes = (s: string) => (s.includes('%') ? s.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase()) : s);
/** RFC 3986 reserves `!'()*` too, which encodeURIComponent leaves alone. */
const rfc3986 = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function tryEncode(f: (s: string) => string, s: string): string | undefined {
  try {
    return f(s);
  } catch {
    return undefined; // a lone surrogate: encodeURIComponent throws, and no URL can carry it anyway
  }
}

/**
 * Every written form of `value` this screen looks for, by encoding, with `true` for the forms only binary bytes need. Base64 is
 * cut to the part fixed by the value's own bytes at each alignment: skip 0, 1 or 2 bytes, then take whole 3-byte groups. Wherever
 * the value sits in a larger encoded blob, one of the three is in the encoded text.
 */
function formsOf(value: string): [ScreenEncoding, string, boolean][] {
  const out: [ScreenEncoding, string, boolean][] = [];
  const plains = [...new Set([value, value.normalize('NFC'), value.normalize('NFD')])];
  for (const p of plains) out.push(['plain', p, false]);
  for (const p of plains) {
    const bytes = Buffer.from(p, 'utf8');
    for (let skip = 0; skip < 3; skip++) {
      const groups = Math.floor((bytes.length - skip) / 3);
      if (groups < 2) continue;
      const core = bytes.subarray(skip, skip + groups * 3);
      out.push(['base64', core.toString('base64'), false], ['base64', core.toString('base64url'), false]);
    }
    const h = bytes.toString('hex');
    out.push(['hex', h, false], ['hex', h.toUpperCase(), false]);
    const form = tryEncode((s) => new URLSearchParams({ v: s }).toString().slice(2), p);
    for (const u of [tryEncode(encodeURIComponent, p), tryEncode(encodeURI, p), tryEncode(rfc3986, p), form]) {
      if (u === undefined) continue;
      out.push(['url', u, false], ['url', lowerEscapes(u), true]);
    }
  }
  // A form identical to an earlier one is the same needle (a plain value URL encoding leaves alone is plain, not url).
  const seen = new Set<string>();
  return out.filter(([, text]) => text.length >= MIN_SCREEN_CHARS && !seen.has(text) && seen.add(text));
}

/**
 * `text` with every line break (\n and \r) taken out, and where each kept character sat in `text`. Base64 is wrapped at a column
 * by many tools (76 by default for GNU `base64`, 64 for PEM), and a break can fall anywhere inside a value, so base64 needles are
 * looked for here, where the breaks no longer split them. One pass, linear. `undefined` when there is no break to take out.
 */
interface Unwrapped {
  text: string;
  /** `at[i]` is the index in the original text of `text[i]`, and one more entry, the original length. Empty unless asked for. */
  at: number[];
}
function unwrap(text: string, withMap: boolean): Unwrapped | undefined {
  if (!/[\r\n]/.test(text)) return undefined;
  let out = '';
  const at: number[] = [];
  let from = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text.charCodeAt(i) === 10 || text.charCodeAt(i) === 13) {
      if (i > from) {
        out += text.slice(from, i);
        if (withMap) for (let j = from; j < i; j++) at.push(j);
      }
      from = i + 1;
    }
  }
  if (withMap) at.push(text.length);
  return { text: out, at };
}

const B64_CHAR = /[A-Za-z0-9+/=_-]/;
/** How many characters of plain text, counted from the line break, say that a neighbouring line is more of the same base64. */
const JOINED_CHARS = 6;
/** Wrapping tools use a column of at least this many characters, so from here on a change of line length means something. */
const WRAP_COLUMN = 40;

/**
 * A base64 hit in the unwrapped view reaches a line break: is the line on the other side more of the same blob, or somebody's words?
 * `cut` is the index in `flat.text` of the first character after the break, `end` is where the base64 characters of the line being
 * judged stop (its end when `forward`, its start when not), `phase` is any index where a group of four starts, and `from` is where
 * the blob starts as far as it is known.
 *
 * A wrapping tool makes lines of one length and only the last is shorter. So a line as long as the hit's own is the same blob, and a
 * blob whose line got shorter is over. Where the lengths say nothing (one line, or a short uneven wrap) the line is decoded at the
 * hit's own alignment: the text of a canary is plain and unbroken around the marker, so what belongs to it reads as text right from
 * the break, and ordinary words nearly always decode to bytes that are not. Some words do pass (OK, VERDICT) and are blanked too:
 * hiding a word is the safe mistake. What decoding can leave of a canary is fewer than JOINED_CHARS characters of its random tail.
 */
function sameBlob(text: string, flat: Unwrapped, cut: number, end: number, phase: number, forward: boolean, from: number): boolean {
  const lineStart = (i: number) => Math.max(text.lastIndexOf('\n', i), text.lastIndexOf('\r', i)) + 1;
  const isEol = (i: number) => text[i] === '\n' || text[i] === '\r';
  const lineEnd = (i: number) => {
    let e = i;
    while (e < text.length && !isEol(e)) e++;
    return e;
  };
  const before = flat.at[cut - 1]!;
  const after = flat.at[cut]!;
  const upper = before + 1 - lineStart(before);
  const lower = lineEnd(after) - after;
  if (forward) {
    // The hit's line is shorter than the blob's line above it, so it was the last one.
    let e = lineStart(before);
    if (flat.at[from]! < e) {
      while (e > 0 && isEol(e - 1)) e--;
      const above = e - lineStart(e - 1);
      if (above >= WRAP_COLUMN && upper < above) return false;
    }
  } else {
    // The line above is shorter than the hit's own run, so it was never a full line of this blob.
    let e = cut;
    while (e < flat.text.length && flat.at[e]! === after + (e - cut) && B64_CHAR.test(flat.text[e]!)) e++;
    if (e - cut >= WRAP_COLUMN && upper < e - cut) return false;
  }
  const whole = !forward || flat.at[end - 1]! + 1 === lineEnd(after);
  if (whole && upper === lower) return true;
  if (flat.text[cut - 1] === '=' && flat.text[cut] !== '=') return false; // padding: the blob before the break is complete

  // The few groups of four next to the break, on the judged line's side, with the group the break may have cut in two.
  const groupAt = (i: number) => i - ((((i - phase) % 4) + 4) % 4);
  const span = (JOINED_CHARS / 3 + 2) * 4;
  const first = forward ? groupAt(cut) : Math.max(groupAt(end + 3), groupAt(cut - span));
  const last = forward ? Math.min(end, first + span) : Math.min(flat.text.length, groupAt(cut + 3));
  const bytes = Buffer.from(flat.text.slice(first, last), 'base64');
  // Only bytes with bits on the judged line count: byte k of the slice is written in characters floor(k*8/6) to floor((k*8+7)/6).
  const mine = [...bytes].filter((_, k) => (forward ? first + Math.floor((k * 8 + 7) / 6) >= cut : first + Math.floor((k * 8) / 6) < cut));
  if (mine.length === 0) return false; // too short to hold a character of anything
  if (!forward) mine.reverse();
  const stop = mine.findIndex((b) => !((b >= 32 && b < 127) || b === 9 || b === 10 || b === 13));
  return stop === -1 || stop >= JOINED_CHARS;
}

const MARKER_FORMS = formsOf(CANARY_MARKER);
const codePoints = (s: string) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

function buildNeedles(opts: ScreenOptions | undefined): { needles: Needle[]; skipped: number } {
  const needles: Needle[] = MARKER_FORMS.map(([encoding, text, bytesOnly]) => ({ kind: 'canary-marker', encoding, text, bytesOnly }));
  const short = new Set<string>();
  const lists: [ExactKind, readonly string[] | undefined][] = [
    ['known-value', opts?.known],
    ['canary', opts?.canaries],
  ];
  for (const [kind, list] of lists) {
    for (const v of new Set(list ?? [])) {
      if (typeof v !== 'string') continue;
      if (codePoints(v) < MIN_SCREEN_CHARS) {
        short.add(v);
        continue;
      }
      for (const [encoding, text, bytesOnly] of formsOf(v)) needles.push({ kind, encoding, text, bytesOnly });
    }
  }
  return { needles, skipped: short.size };
}

/**
 * An exact subresource-integrity hash, as lockfiles write them: the algorithm, a dash, and base64 of exactly that digest's length,
 * not followed by more base64. Bounded quantifiers only, so the scan stays linear (see the timing tests in secret-scan.test.ts).
 */
const SRI_HASH =
  /\bsha(?:1-[A-Za-z0-9+/]{27}=|256-[A-Za-z0-9+/]{43}=|384-[A-Za-z0-9+/]{64}|512-[A-Za-z0-9+/]{86}==)(?![A-Za-z0-9+/=])/g;

/** findSecrets on `text`, less the `random-string` hit of an exact integrity hash. Any other shape inside a hash still counts. */
function shapeKinds(text: string): SecretKind[] {
  const hashes: string[] = [];
  const rest = text.replace(SRI_HASH, (m) => {
    hashes.push(m.slice(m.indexOf('-') + 1));
    return ' ';
  });
  const found = new Set(findSecrets(rest));
  if (hashes.length > 0) for (const k of findSecrets(hashes.join(' '))) if (k !== 'random-string') found.add(k);
  return [...found];
}

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/**
 * The allowlist as a tree of segments. Array items and the any-key wildcard get keys no object key can equal, since every name in
 * the allowlist is checked to be an identifier.
 */
const ITEM = '\u0000[]';
const ANY_KEY = '\u0000*';
interface FieldNode {
  children: Map<string, FieldNode>;
  /** Set when an allowlist entry ends here: the text a hit at or below this node is reported under. */
  name?: string;
}

const FIELD_PART = /^([A-Za-z_$][A-Za-z0-9_$-]*|\*)?((?:\[\])*)$/;

function buildFieldTree(fields: readonly string[] | undefined): FieldNode {
  const root: FieldNode = { children: new Map() };
  for (const entry of fields ?? []) {
    if (typeof entry !== 'string' || entry === '') throw new TypeError('screen: a fields entry must be a non-empty string');
    const segs: string[] = [];
    entry.split('.').forEach((part, i) => {
      const m = FIELD_PART.exec(part);
      if (!m || (i > 0 && !m[1]) || (!m[1] && !m[2])) throw new TypeError(`screen: malformed fields entry ${JSON.stringify(entry)}`);
      if (m[1]) segs.push(m[1] === '*' ? ANY_KEY : m[1]);
      for (let k = 0; k < (m[2] ?? '').length / 2; k++) segs.push(ITEM);
    });
    if (segs.length > MAX_FIELD_DEPTH) throw new TypeError(`screen: fields entry deeper than ${MAX_FIELD_DEPTH} segments`);
    let node = root;
    for (const s of segs) {
      let next = node.children.get(s);
      if (!next) node.children.set(s, (next = { children: new Map() }));
      node = next;
    }
    node.name = entry;
  }
  return root;
}

/**
 * Where a walk is, in constant space: the allowlist node it is at (none once it has left the allowlist), the deepest allowlisted
 * name on the way, and whether it is below that name. A deep value costs one of these per level and no strings.
 */
interface Where {
  node: FieldNode | undefined;
  name: string | undefined;
  below: boolean;
}

/** One step down: `seg` is an object or Map key, ITEM for an array or Set item, or ANY_KEY for a key slot itself. */
function step(at: Where, seg: string): Where {
  const n = at.node;
  const next = n && (n.children.get(seg) ?? (seg !== ITEM ? n.children.get(ANY_KEY) : undefined));
  if (next?.name !== undefined) return { node: next, name: next.name, below: false };
  return { node: next, name: at.name, below: true };
}

function fieldOf(at: Where, isRoot: boolean): string {
  if (isRoot) return ROOT_FIELD;
  if (at.name === undefined) return HIDDEN_FIELD;
  return at.below ? `${at.name}.*` : at.name;
}

const BOXED = [String, Number, Boolean, BigInt, Symbol] as const;
const isPlainObject = (v: object) => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

/**
 * Screen `value` for leaked secrets. `value` may be a string, a number, a bigint, a byte array (any typed array, a DataView, an
 * ArrayBuffer or a Buffer), or any array, Set, Map or object holding those, nested to any depth and with cycles. An object that is
 * not plain (an Error, a URL, a boxed string, a class instance) is screened by its text (`String(value)`, unless that is only
 * `[object ...]`) and by every own string-keyed property, enumerable or not. A patch is screened by passing its parts, for example
 * `{ files: [{ path, added: [...lines], binary: bytes }], commits: [{ message }] }` with
 * `fields: ['files[].path', 'files[].added[]', 'files[].binary', 'commits[].message']`: file names are strings like any other,
 * and binary files are bytes.
 *
 * Read the file comment for the rules. Exact values, canaries and the marker set `refused`; shape rules set `flagged`.
 */
export function screen(value: unknown, opts?: ScreenOptions): ScreenResult {
  const tree = buildFieldTree(opts?.fields);
  const { needles, skipped } = buildNeedles(opts);
  const found = new Map<string, ScreenHit>();
  const kindsSeen = new Set<ScreenKind>();
  let refused = false;
  let flagged = false;
  let truncated = false;

  const record = (kind: ScreenKind, field: string, encoding?: ScreenEncoding) => {
    kindsSeen.add(kind);
    if (encoding) refused = true;
    else flagged = true;
    const id = `${field}\u0000${kind}\u0000${encoding ?? ''}`;
    if (found.has(id)) return;
    if (found.size >= MAX_HITS) {
      truncated = true;
      return;
    }
    found.set(id, encoding ? { kind, field, encoding, action: 'refuse' } : { kind, field, action: 'warn' });
  };

  /** Every rule on one string: the kinds found, with an encoding for the exact ones. */
  const hitsIn = (text: string): [ScreenKind, ScreenEncoding | undefined][] => {
    const out: [ScreenKind, ScreenEncoding | undefined][] = [];
    let escaped: string | undefined;
    let flat: Unwrapped | undefined | null = null;
    for (const n of needles) {
      if (n.bytesOnly || n.text.length > text.length) continue;
      const hay = n.encoding === 'url' ? (escaped ??= upperEscapes(text)) : text;
      if (hay.includes(n.text)) {
        out.push([n.kind, n.encoding]);
        continue;
      }
      if (n.encoding === 'base64') {
        if (flat === null) flat = unwrap(text, false);
        if (flat?.text.includes(n.text)) out.push([n.kind, n.encoding]);
      }
    }
    for (const kind of shapeKinds(text)) out.push([kind, undefined]);
    return out;
  };
  const screenText = (text: string, field: string) => {
    for (const [kind, encoding] of hitsIn(text)) record(kind, field, encoding);
  };
  /** Keys repeat (every item of an array of objects has the same ones), so a short key's hits are worked out once. Bounded. */
  const keyCache = new Map<string, [ScreenKind, ScreenEncoding | undefined][]>();
  const screenKey = (key: string, field: string) => {
    let hits = keyCache.get(key);
    if (!hits) {
      hits = hitsIn(key);
      if (key.length <= 256 && keyCache.size < 10_000) keyCache.set(key, hits);
    }
    for (const [kind, encoding] of hits) record(kind, field, encoding);
  };

  const screenBytes = (bytes: Buffer, field: string) => {
    let text: string | undefined;
    try {
      text = STRICT_UTF8.decode(bytes);
    } catch {
      text = undefined;
    }
    if (text !== undefined) {
      screenText(text, field);
      return;
    }
    let flat: Buffer | undefined;
    for (const n of needles) {
      n.bytes ??= Buffer.from(n.text, 'utf8');
      if (n.bytes.length <= bytes.length && bytes.indexOf(n.bytes) !== -1) record(n.kind, field, n.encoding);
      else if (n.encoding === 'base64') {
        flat ??= Buffer.from(bytes.filter((b) => b !== 10 && b !== 13));
        if (n.bytes.length <= flat.length && flat.indexOf(n.bytes) !== -1) record(n.kind, field, n.encoding);
      }
    }
  };

  /** Screens a key as text, reported at the key's own slot (never under its name), and returns where its value sits. */
  const enterKey = (at: Where, key: string): Where => {
    screenKey(key, fieldOf(step(at, ANY_KEY), false));
    return step(at, key);
  };

  const seen = new Set<object>();
  const start: Where = { node: tree, name: undefined, below: false };
  const stack: [unknown, Where, boolean][] = [[value, start, true]];
  while (stack.length > 0) {
    const [v, at, isRoot] = stack.pop() as [unknown, Where, boolean];
    if (typeof v === 'string') {
      screenText(v, fieldOf(at, isRoot));
      continue;
    }
    if (typeof v === 'number' || typeof v === 'bigint') {
      const text = String(v);
      for (const n of needles) if (n.encoding === 'plain' && text.includes(n.text)) record(n.kind, fieldOf(at, isRoot), n.encoding);
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      screenBytes(Buffer.from(v.buffer, v.byteOffset, v.byteLength), fieldOf(at, isRoot));
      continue;
    }
    if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)) {
      screenBytes(Buffer.from(v), fieldOf(at, isRoot));
      continue;
    }
    if (Array.isArray(v) || v instanceof Set) {
      const item = step(at, ITEM);
      for (const x of v) stack.push([x, item, false]);
      continue;
    }
    if (v instanceof Map) {
      for (const [k, x] of v) {
        if (typeof k === 'string') stack.push([x, enterKey(at, k), false]);
        else {
          const slot = step(at, ANY_KEY);
          stack.push([k, slot, false], [x, slot, false]);
        }
      }
      continue;
    }
    if (!isPlainObject(v)) {
      let text: string | undefined;
      try {
        text = String(v);
      } catch {
        text = undefined;
      }
      if (text !== undefined && !/^\[object [^\]]*\]$/.test(text)) stack.push([text, at, isRoot]);
      if (BOXED.some((B) => v instanceof B)) continue; // its text is all of it; its own keys are one per character
    }
    for (const k of Object.getOwnPropertyNames(v)) {
      let x: unknown;
      try {
        x = (v as Record<string, unknown>)[k];
      } catch {
        continue; // a getter that throws holds nothing we can read
      }
      stack.push([x, enterKey(at, k), false]);
    }
  }

  const kindIndex = (k: ScreenKind) => SCREEN_KINDS.indexOf(k);
  const hits = [...found.values()].sort(
    (a, b) =>
      (a.field < b.field ? -1 : a.field > b.field ? 1 : 0) ||
      kindIndex(a.kind) - kindIndex(b.kind) ||
      ENCODING_ORDER.indexOf(a.encoding ?? 'plain') - ENCODING_ORDER.indexOf(b.encoding ?? 'plain'),
  );
  return {
    refused,
    flagged,
    kinds: SCREEN_KINDS.filter((k) => kindsSeen.has(k)),
    fields: [...new Set(hits.map((h) => h.field))].sort(),
    hits,
    truncated,
    skipped,
  };
}

/**
 * What `blankOutput` writes in place of a message it could not check: the one sentence that says nothing was lost silently.
 */
export const UNCHECKED_TEXT = '[a held-back message: the screen could not check it]';

export interface BlankOptions {
  /** Secret values this side holds (a bot token). Blanked wherever they show, plain or encoded. */
  known?: readonly string[];
  /** Canary values this side was told about. Blanked like `known`. */
  canaries?: readonly string[];
}

export interface BlankResult {
  /** The text with every hit blanked. The same string, untouched, when there was no hit. The fixed UNCHECKED_TEXT when `unchecked`. */
  text: string;
  /** True when something was blanked. */
  blanked: boolean;
  /** True when the screen threw: nothing could say the text was clean, so it was held back whole. */
  unchecked: boolean;
}

/**
 * The output door's screen (ADR 0017 point 5, the channels): the exact rules of `screen()` (a held value, a canary, the canary marker,
 * each also in base64, hex and URL encoding), but blanking each hit in place instead of reporting it. A channel's text is for a person
 * to read, so the message still goes out with `[blanked]` where the hit was: never dropped silently, never the matched text.
 *
 * A held value or a canary is blanked exactly where it was found. The marker is not the whole of a canary (the canaries carry
 * random text around it), so a marker hit blanks the unbroken run of non-space characters around it, which is the canary as it was
 * written. A base64 hit likewise blanks the whole base64 run it sits in. The shape rules are not run: a person's own words and a lockfile hash look like secrets, and blanking them would break
 * messages (the same reason the worker's screen does not blank `result`).
 *
 * Never throws. A screen that fails holds the whole text back and says so (`unchecked`), since it cannot say the text is clean.
 * Never returns the matched text and never logs it: a caller may log `blanked` and `unchecked` and nothing else about a hit.
 */
export function blankOutput(text: string, opts?: BlankOptions): BlankResult {
  try {
    if (typeof text !== 'string') return { text: UNCHECKED_TEXT, blanked: true, unchecked: true };
    const { needles } = buildNeedles(opts);
    // `upperEscapes` keeps every position, so the URL needles can be looked for in it and the spans cut from `text`.
    const upper = upperEscapes(text);
    const spans: [number, number][] = [];
    const flat = unwrap(text, true);
    for (const n of needles) {
      if (n.bytesOnly || n.text.length > text.length) continue;
      // Plain, hex and URL forms are looked for in the text as it is. A base64 form is looked for twice: as it is, and with the line
      // breaks taken out (so a value wrapped at any column is found), the second time with the spans mapped back to the text.
      const views: [string, number[] | undefined][] = [[n.encoding === 'url' ? upper : text, undefined]];
      if (n.encoding === 'base64' && flat) views.push([flat.text, flat.at]);
      for (const [hay, map] of views) {
        // The edge of a hit is grown out to its run, so the next search starts at the end of that run, not at the end of the needle:
        // every character is then read a bounded number of times, and a long hostile run costs one pass, not one pass per hit.
        // In the line-breaks-removed view the run is the base64 alphabet only, and it crosses a line break only into a line that is more
        // of the same blob (`sameBlob`), so the words on the lines around it stay. The plain marker keeps `\S`, and so does a marker form
        // found in the text as it is.
        const edge = map ? B64_CHAR : n.kind === 'canary-marker' ? /\S/ : n.encoding === 'base64' ? B64_CHAR : undefined;
        const isBreak = (i: number) => map !== undefined && map[i]! !== map[i - 1]! + 1; // between hay[i - 1] and hay[i]
        let reach = 0;
        for (let at = hay.indexOf(n.text); at !== -1; at = hay.indexOf(n.text, Math.max(reach, at + n.text.length))) {
          let from = at;
          let to = at + n.text.length;
          // The marker is only part of a canary, and a base64 needle is only the part of the encoding that the value's own bytes fix
          // (the characters at its edges depend on what sits next to it). Both reach out to the whole run, so nothing of either is left.
          if (edge) {
            // One line at a time: out to a break, then over it only if the line there is more of the same.
            for (;;) {
              while (from > reach && !isBreak(from) && edge.test(hay[from - 1]!)) from--;
              if (from <= reach || !isBreak(from) || !edge.test(hay[from - 1]!)) break;
              let start = from - 1;
              while (start > reach && !isBreak(start) && edge.test(hay[start - 1]!)) start--;
              if (!sameBlob(text, flat!, from, start, at, false, from)) break;
              from = start;
            }
            for (;;) {
              while (to < hay.length && !isBreak(to) && edge.test(hay[to]!)) to++;
              if (to >= hay.length || !isBreak(to) || !edge.test(hay[to]!)) break;
              let end = to + 1;
              while (end < hay.length && !isBreak(end) && edge.test(hay[end]!)) end++;
              if (!sameBlob(text, flat!, to, end, at, true, from)) break;
              to = end;
            }
          }
          reach = to;
          spans.push(map ? [map[from]!, map[to - 1]! + 1] : [from, to]);
        }
      }
    }
    if (spans.length === 0) return { text, blanked: false, unchecked: false };
    spans.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let out = '';
    let done = 0;
    for (const [from, to] of spans) {
      if (to <= done) continue;
      out += text.slice(done, Math.max(from, done)) + (from >= done ? BLANK : '');
      done = to;
    }
    return { text: out + text.slice(done), blanked: true, unchecked: false };
  } catch {
    return { text: UNCHECKED_TEXT, blanked: true, unchecked: true };
  }
}

/**
 * Which of the two canary kinds are in `text` (ADR 0017, Decision 5): what an output door records after it blanked something, so the
 * watchdog can page. Kinds only, never the text. A value this side holds that is no canary is not counted.
 */
export function canaryKindsIn(text: string, canaries: readonly string[] = []): ('canary' | 'canary-marker')[] {
  return screen(text, { canaries }).kinds.filter((k): k is 'canary' | 'canary-marker' => k === 'canary' || k === 'canary-marker');
}

/**
 * `value` with `fn` applied to every string in it: strings, arrays and plain objects, to a bounded depth (anything deeper or of
 * another kind is left as it is). Keys are kept. For an output door that cuts fields to fit (a line of 300 characters): the door
 * blanks every field whole first, with this, so a cut can never land inside a value and leave a piece of it.
 */
export function mapStrings<T>(value: T, fn: (text: string) => string, depth = 0): T {
  if (typeof value === 'string') return fn(value) as T;
  if (depth >= 24 || typeof value !== 'object' || value === null) return value;
  if (Array.isArray(value)) return value.map((x) => mapStrings(x, fn, depth + 1)) as T;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn, depth + 1)])) as T;
}
