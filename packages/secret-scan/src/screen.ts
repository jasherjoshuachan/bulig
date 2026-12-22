/**
 * `screen()`: one check for every door a secret could leave by (ADR 0017, point 5). It walks every string, number and byte array
 * in a value (an event payload, a patch) and reports what it found by kind and field name only.
 *
 * Two kinds of rule, two outcomes:
 *
 * - **Refuse** (fail closed). A value the caller holds (`known`), a canary it planted (`canaries`), or the fixed canary marker
 *   (`CANARY_MARKER`), which every canary carries so a door that never held a canary's value still knows one. Each is looked for
 *   as written and, as a tripwire, in base64 (standard and URL-safe, at all three byte alignments, so a value inside a larger
 *   encoded blob is found too), hex (lower and upper case) and URL encoding (component, path and form encoding, upper or lower
 *   case escapes), all of its UTF-8 bytes. A hit is a leak, not a guess.
 * - **Warn** (fail open). The shape rules of `findSecrets`, unchanged: credential prefixes and long random-looking strings. They
 *   catch real non-secrets, so a caller flags these and lets a person look. Lockfile integrity hashes (the `sha512-<base64>` form
 *   npm, pnpm and yarn write) are the commonest of those, so an exact integrity hash is dropped before the shape rules run. It is
 *   not dropped before the exact checks: a known value disguised as one is still refused.
 *
 * What it does not catch, by design (ADR 0017: the screen is a tripwire for accidents and simple attacks, not a guarantee): a value
 * split across fields, strings, lines, commits or calls; reversed, re-ordered or written as character codes; encoded any other way
 * (base32, base85 as in git binary patches, UTF-16, mixed-case hex, MIME line-wrapped base64, HTML or JSON escapes); compressed or
 * encrypted; or sent out by a route that never passes a door. Shape rules do not run on bytes that are not valid UTF-8: a binary
 * file is full of accidental runs.
 *
 * What a result never holds: the matched text, any part of a known value or canary, or a key it found under. Field names are
 * built from object keys only when a key is a plain identifier of at most 40 characters that no rule fires on and that is not part
 * of any known value or canary, in any of the forms looked for (so a value split over several keys cannot be read off the field
 * names); any other key shows as `*`. A short key ("id") is hidden whenever a held value happens to contain it: that costs a name
 * on a card, where showing it could leak. Every array item, at any index, is `[]`. Fields come back sorted, so
 * their order carries nothing either.
 */
// Only functions and types from index.ts, never a value read at load time: index.ts re-exports this file, so a value imported
// from it here would not be set yet when the package is loaded through index.ts.
import { findSecrets, type SecretKind } from './index.ts';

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

/** The field name of the value itself, when the value passed in is a string or bytes. */
export const ROOT_FIELD = '(root)';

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
}

export interface ScreenHit {
  kind: ScreenKind;
  /** Where: `result`, `evidence[].target`, `files[].path`, `byFile.*`, or ROOT_FIELD. Never the matched text or a key it was under. */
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
  /** One per kind, field and encoding, ordered by field, then kind, then encoding. */
  hits: ScreenHit[];
  /** How many distinct known values and canaries were too short to look for (under MIN_SCREEN_CHARS code points). */
  skipped: number;
}

type ExactKind = 'known-value' | 'canary' | 'canary-marker';

interface Needle {
  kind: ExactKind;
  encoding: ScreenEncoding;
  text: string;
  /** The UTF-8 bytes of `text`, for screening binary data. Made on first use. */
  bytes?: Buffer;
}

const ENCODING_ORDER: readonly ScreenEncoding[] = ['plain', 'base64', 'hex', 'url'];

const lowerEscapes = (s: string) => s.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());

function tryEncode(f: (s: string) => string, s: string): string | undefined {
  try {
    return f(s);
  } catch {
    return undefined; // a lone surrogate: encodeURIComponent throws, and no URL can carry it anyway
  }
}

/**
 * Every written form of `value` this screen looks for, by encoding. Base64 is cut to the part fixed by the value's own bytes at
 * each alignment: skip 0, 1 or 2 bytes, then take whole 3-byte groups. Wherever the value sits in a larger encoded blob, one of the
 * three is in the encoded text.
 */
function formsOf(value: string): [ScreenEncoding, string][] {
  const out: [ScreenEncoding, string][] = [];
  const plains = [...new Set([value, value.normalize('NFC'), value.normalize('NFD')])];
  for (const p of plains) out.push(['plain', p]);
  for (const p of plains) {
    const bytes = Buffer.from(p, 'utf8');
    for (let skip = 0; skip < 3; skip++) {
      const groups = Math.floor((bytes.length - skip) / 3);
      if (groups < 2) continue;
      const core = bytes.subarray(skip, skip + groups * 3);
      out.push(['base64', core.toString('base64')], ['base64', core.toString('base64url')]);
    }
    const h = bytes.toString('hex');
    out.push(['hex', h], ['hex', h.toUpperCase()]);
    const form = tryEncode((s) => new URLSearchParams({ v: s }).toString().slice(2), p);
    for (const u of [tryEncode(encodeURIComponent, p), tryEncode(encodeURI, p), form]) {
      if (u === undefined) continue;
      out.push(['url', u], ['url', lowerEscapes(u)]);
    }
  }
  // A form identical to an earlier one is the same needle (a plain value URL encoding leaves alone is plain, not url).
  const seen = new Set<string>();
  return out.filter(([, text]) => text.length >= MIN_SCREEN_CHARS && !seen.has(text) && seen.add(text));
}

const MARKER_FORMS = formsOf(CANARY_MARKER);
const codePoints = (s: string) => {
  let n = 0;
  for (const _ of s) n++;
  return n;
};

function buildNeedles(opts: ScreenOptions | undefined): { needles: Needle[]; heldForms: string[]; skipped: number } {
  const needles: Needle[] = MARKER_FORMS.map(([encoding, text]) => ({ kind: 'canary-marker', encoding, text }));
  const heldForms: string[] = [];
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
      for (const [encoding, text] of formsOf(v)) {
        needles.push({ kind, encoding, text });
        heldForms.push(text);
      }
    }
  }
  return { needles, heldForms, skipped: short.size };
}

/**
 * An exact subresource-integrity hash, as lockfiles write them: the algorithm, a dash, and base64 of exactly that digest's length,
 * not followed by more base64. Bounded quantifiers only, so the scan stays linear (see the timing tests in secret-scan.test.ts).
 */
const SRI_HASH =
  /\bsha(?:1-[A-Za-z0-9+/]{27}=|256-[A-Za-z0-9+/]{43}=|384-[A-Za-z0-9+/]{64}|512-[A-Za-z0-9+/]{86}==)(?![A-Za-z0-9+/=])/g;

const shapeKinds = (text: string): SecretKind[] => findSecrets(text.replace(SRI_HASH, ' '));

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true });

/** A key shown in a field name must look like a property a program chose, not data. */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]{0,39}$/;

/** A field path as a linked list, so walking a deep value costs nothing until a hit needs its name. */
interface Path {
  parent: Path | undefined;
  seg: string;
}

function fieldName(path: Path | undefined): string {
  const segs: string[] = [];
  for (let p = path; p; p = p.parent) segs.push(p.seg);
  segs.reverse();
  let out = '';
  for (const s of segs) out += s === '[]' || out === '' ? s : `.${s}`;
  return out === '' ? ROOT_FIELD : out;
}

/**
 * Screen `value` for leaked secrets. `value` may be a string, a number, a bigint, a byte array (any typed array, a DataView, an
 * ArrayBuffer or a Buffer), or any array, Set, Map or plain object holding those, nested to any depth and with cycles. A patch is
 * screened by passing its parts, for example `{ files: [{ path, added: [...lines], binary: bytes }], commits: [{ message }] }`:
 * file names are strings like any other, and binary files are bytes.
 *
 * Read the file comment for the rules. Exact values, canaries and the marker set `refused`; shape rules set `flagged`.
 */
export function screen(value: unknown, opts?: ScreenOptions): ScreenResult {
  const { needles, heldForms, skipped } = buildNeedles(opts);
  const found = new Map<string, ScreenHit>();
  const record = (kind: ScreenKind, path: Path | undefined, encoding?: ScreenEncoding) => {
    const field = fieldName(path);
    const id = `${field}\u0000${kind}\u0000${encoding ?? ''}`;
    if (found.has(id)) return;
    const hit: ScreenHit = encoding ? { kind, field, encoding, action: 'refuse' } : { kind, field, action: 'warn' };
    found.set(id, hit);
  };

  /** Runs every rule on one string; returns true when any rule fired. */
  const screenText = (text: string, path: Path | undefined): boolean => {
    let any = false;
    for (const n of needles) {
      if (n.text.length <= text.length && text.includes(n.text)) {
        record(n.kind, path, n.encoding);
        any = true;
      }
    }
    for (const kind of shapeKinds(text)) {
      record(kind, path);
      any = true;
    }
    return any;
  };

  const screenBytes = (bytes: Buffer, path: Path | undefined) => {
    let text: string | undefined;
    try {
      text = STRICT_UTF8.decode(bytes);
    } catch {
      text = undefined;
    }
    if (text !== undefined) {
      screenText(text, path);
      return;
    }
    for (const n of needles) {
      n.bytes ??= Buffer.from(n.text, 'utf8');
      if (n.bytes.length <= bytes.length && bytes.indexOf(n.bytes) !== -1) record(n.kind, path, n.encoding);
    }
  };

  /** The segment a key gets in a field name. Screens the key itself as a side effect, reporting a hit under the `*` it becomes. */
  const keySegment = (key: string, parent: Path | undefined): string => {
    const hidden: Path = { parent, seg: '*' };
    if (screenText(key, hidden)) return '*';
    if (!IDENTIFIER.test(key)) return '*';
    if (heldForms.some((f) => f.includes(key))) return '*';
    return key;
  };

  const seen = new Set<object>();
  const stack: [unknown, Path | undefined][] = [[value, undefined]];
  while (stack.length > 0) {
    const [v, path] = stack.pop() as [unknown, Path | undefined];
    if (typeof v === 'string') {
      screenText(v, path);
      continue;
    }
    if (typeof v === 'number' || typeof v === 'bigint') {
      const text = String(v);
      for (const n of needles) if (n.encoding === 'plain' && text.includes(n.text)) record(n.kind, path, n.encoding);
      continue;
    }
    if (typeof v !== 'object' || v === null) continue;
    if (seen.has(v)) continue;
    seen.add(v);
    if (ArrayBuffer.isView(v)) {
      screenBytes(Buffer.from(v.buffer, v.byteOffset, v.byteLength), path);
      continue;
    }
    if (v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer)) {
      screenBytes(Buffer.from(v), path);
      continue;
    }
    if (Array.isArray(v) || v instanceof Set) {
      const item: Path = { parent: path, seg: '[]' };
      for (const x of v) stack.push([x, item]);
      continue;
    }
    if (v instanceof Map) {
      for (const [k, x] of v) {
        const seg = typeof k === 'string' ? keySegment(k, path) : '*';
        if (typeof k !== 'string') stack.push([k, { parent: path, seg: '*' }]);
        stack.push([x, { parent: path, seg }]);
      }
      continue;
    }
    for (const k of Object.keys(v)) stack.push([(v as Record<string, unknown>)[k], { parent: path, seg: keySegment(k, path) }]);
  }

  const kindIndex = (k: ScreenKind) => SCREEN_KINDS.indexOf(k);
  const hits = [...found.values()].sort(
    (a, b) =>
      (a.field < b.field ? -1 : a.field > b.field ? 1 : 0) ||
      kindIndex(a.kind) - kindIndex(b.kind) ||
      ENCODING_ORDER.indexOf(a.encoding ?? 'plain') - ENCODING_ORDER.indexOf(b.encoding ?? 'plain'),
  );
  const kinds = SCREEN_KINDS.filter((k) => hits.some((h) => h.kind === k));
  return {
    refused: hits.some((h) => h.action === 'refuse'),
    flagged: hits.some((h) => h.action === 'warn'),
    kinds,
    fields: [...new Set(hits.map((h) => h.field))].sort(),
    hits,
    skipped,
  };
}
