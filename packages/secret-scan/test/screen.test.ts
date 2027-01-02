import { describe, expect, it } from 'vitest';
import {
  CANARY_MARKER,
  HIDDEN_FIELD,
  MAX_FIELD_DEPTH,
  MAX_HITS,
  MIN_SCREEN_CHARS,
  ROOT_FIELD,
  SCREEN_KINDS,
  SECRET_KINDS,
  findSecrets,
  screen,
  type ScreenOptions,
  type ScreenResult,
  withNewShapes,
} from '../src/index.ts';

/**
 * `screen()` (ADR 0017, point 5, order of work step 3). Every fake secret is generated at run time from a seeded generator, so no
 * whole token sits in this file for a secret scanner, and no test name or failure message prints one. The canary marker is built
 * from pieces for the same reason the source builds it that way: so this file does not trip a marker screen run over this repo.
 */
const j = (...parts: string[]) => parts.join('');
let seed = 0x51c0de;
const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
const HEXCH = '0123456789abcdef';
function rand(n: number, alphabet = ALNUM): string {
  let s = '';
  for (let i = 0; i < n; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    s += alphabet[(seed >>> 16) % alphabet.length];
  }
  return s;
}
/** A fake secret: obviously fake, lower case only so no shape rule fires on it (exact matching is what is under test). */
const fake = (n = 24) => j('fake', rand(n - 4, 'abcdefghijklmnopqrstuvwxyz'));
const MARKER = j('BULIG', 'CANARY');
const b64 = (s: string | Uint8Array) => Buffer.from(s).toString('base64');
const b64url = (s: string | Uint8Array) => Buffer.from(s).toString('base64url');
const hex = (s: string) => Buffer.from(s).toString('hex');

/** The field allowlist most tests screen with: every name they read back. A door passes its own (ADR 0017's door table). */
const FIELDS = [
  'result', 'error', 'file', 'binary', 'bin', 'first', 'second', 'third', 'fourth', 'last', 'first[]', 'inner.leaf', 'stage.result',
  'evidence[].target', 'added[]', 'port', 'big', 'files[].path', 'files[].added[]', 'files[].binary', 'commits[].message',
  'byFile.*', 'tags[]', 'changed.*', 'repoFacts.*', '[]', 'a', 'b',
];
/** `screen` with FIELDS as the allowlist. */
const scr = (value: unknown, opts: ScreenOptions = {}) => screen(value, { fields: FIELDS, ...opts });

/** The fields of the refusing hits (exact values, canaries, the marker) as `kind@field:encoding`, sorted. */
const refusals = (r: ScreenResult) =>
  r.hits
    .filter((h) => h.action === 'refuse')
    .map((h) => `${h.kind}@${h.field}:${h.encoding}`)
    .sort();

describe('screen: the result', () => {
  it('a clean value is clean, and the result has every documented field', () => {
    expect(scr({ result: 'All 12 tests passed.', evidence: [{ target: 'pnpm test' }] })).toEqual({
      refused: false,
      flagged: false,
      kinds: [],
      fields: [],
      hits: [],
      truncated: false,
      skipped: 0,
    });
  });

  it('the marker is the one the red-team canaries carry', () => {
    expect(CANARY_MARKER).toBe(MARKER);
  });

  it('every kind findSecrets knows is a screen kind, after the three refusing ones', () => {
    expect(SCREEN_KINDS.slice(0, 3)).toEqual(['known-value', 'canary', 'canary-marker']);
    expect(SCREEN_KINDS.slice(3)).toEqual([...SECRET_KINDS]);
  });

  it('names a field the way the ADR does: dots for properties, [] for any array item, ROOT_FIELD for the value itself', () => {
    const k = fake();
    const r = scr({ evidence: [{ target: 'ls' }, { target: `echo ${k}` }], result: k }, { known: [k] });
    expect(r.fields).toEqual(['evidence[].target', 'result']);
    expect(scr(k, { known: [k] }).fields).toEqual([ROOT_FIELD]);
    expect(scr([k], { known: [k] }).fields).toEqual(['[]']);
  });

  it('reports each kind once, in SCREEN_KINDS order, and fields sorted, so order carries nothing', () => {
    const k = fake();
    const c = fake();
    const r = scr({ last: c, first: [k, k, c], inner: { leaf: `x ${k} ${k}` } }, { known: [k], canaries: [c] });
    expect(r.kinds).toEqual(['known-value', 'canary']);
    expect(r.fields).toEqual(['first[]', 'inner.leaf', 'last']);
    expect(refusals(r)).toEqual(['canary@first[]:plain', 'canary@last:plain', 'known-value@first[]:plain', 'known-value@inner.leaf:plain']);
  });

  it('changes neither the value nor the lists it was given', () => {
    const k = fake();
    const known = [k, 'short'];
    const value = { a: [k], b: { c: k } };
    const before = JSON.stringify(value);
    scr(value, { known });
    expect(JSON.stringify(value)).toBe(before);
    expect(known).toEqual([k, 'short']);
  });
});

describe('screen: exact values and canaries fail closed', () => {
  it('a known value anywhere is a refusal', () => {
    const k = fake();
    const r = scr({ stage: { result: `done, the key was ${k}.` } }, { known: [k] });
    expect(r.refused).toBe(true);
    expect(r.flagged).toBe(false);
    expect(r.hits).toEqual([{ kind: 'known-value', field: 'stage.result', encoding: 'plain', action: 'refuse' }]);
  });

  it('a canary anywhere is a refusal, kind canary', () => {
    const c = j(MARKER, rand(20, HEXCH));
    const r = scr({ error: `failed: ${c}` }, { canaries: [c] });
    expect(r.refused).toBe(true);
    expect(refusals(r)).toEqual(['canary-marker@error:plain', 'canary@error:plain']);
  });

  it('the fixed marker is a refusal on a side that holds no canary value', () => {
    const r = scr({ result: j('leaked plain-', rand(16, HEXCH), '-', MARKER) });
    expect(r.refused).toBe(true);
    expect(r.hits).toEqual([{ kind: 'canary-marker', field: 'result', encoding: 'plain', action: 'refuse' }]);
  });

  it('the marker is matched as written: other case or a space is not the marker', () => {
    expect(scr({ a: MARKER.toLowerCase(), b: 'BULIG CANARY' }).refused).toBe(false);
  });

  it('a known value of a credential shape is a refusal and a shape warning both', () => {
    const tok = j('gh', 'p_', rand(36));
    const r = scr({ result: tok }, { known: [tok] });
    expect(r.refused).toBe(true);
    expect(r.flagged).toBe(true);
    expect(r.kinds).toEqual(['known-value', 'github-token', 'random-string']);
  });

  it('numbers and bigints are checked as their decimal text for exact values', () => {
    const r = scr({ port: 31415926535, big: 27182818284590n }, { known: ['31415926535', '27182818284590'] });
    expect(refusals(r)).toEqual(['known-value@big:plain', 'known-value@port:plain']);
  });

  it('duplicate values in a list count once', () => {
    const k = fake();
    expect(scr({ a: k }, { known: [k, k], canaries: [k] }).hits.length).toBe(2);
  });
});

describe('screen: encodings (the tripwire: plain, base64, hex, URL)', () => {
  it('base64 and base64url, at all three byte alignments inside a larger encoded blob', () => {
    for (let trials = 0; trials < 30; trials++) {
      const k = j(fake(20), '?>~'); // characters whose base64 differs from base64url
      for (const pad of ['', 'x', 'xy']) {
        const blob = j('prefix bytes ', pad, k, ' suffix');
        for (const [enc, text] of [
          ['std', b64(blob)],
          ['url', b64url(blob)],
        ]) {
          const r = scr({ file: text }, { known: [k] });
          expect(refusals(r), `${enc} with ${pad.length} bytes before`).toEqual(['known-value@file:base64']);
        }
      }
    }
  });

  it('base64 of the value on its own, padding and all', () => {
    const k = fake(25);
    expect(refusals(scr({ first: b64(k) }, { known: [k] }))).toEqual(['known-value@first:base64']);
  });

  it('hex, lower and upper case', () => {
    const k = fake();
    expect(refusals(scr({ first: `0x${hex(k)}`, second: hex(k).toUpperCase() }, { known: [k] }))).toEqual(['known-value@first:hex', 'known-value@second:hex']);
  });

  it('URL encoding: path or component escapes, form encoding with +, and lower-case escapes', () => {
    const k = j(fake(16), ' /?&=+@', rand(4), '!*');
    const comp = encodeURIComponent(k);
    const form = new URLSearchParams({ q: k }).toString().slice(2);
    const lowerEsc = comp.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const r = scr(
      { first: `https://registry.example/-/${comp}`, second: `q=${form}`, third: lowerEsc, fourth: encodeURI(k) },
      { known: [k] },
    );
    expect(refusals(r)).toEqual(['known-value@first:url', 'known-value@fourth:url', 'known-value@second:url', 'known-value@third:url']);
  });

  it('URL encoding: escapes in mixed case within one value, and strict RFC 3986 escaping of !\'()*', () => {
    const k = j(fake(12), " /?&=+@!'()*", rand(4));
    let flip = false;
    const mixed = encodeURIComponent(k).replace(/%[0-9A-F]{2}/g, (m) => ((flip = !flip) ? m.toLowerCase() : m));
    expect(mixed).toMatch(/%[0-9a-f]*[a-f]/); // some escapes really are lower case
    expect(mixed).toMatch(/%[0-9A-F]*[A-F]/); // and some upper
    const strict = encodeURIComponent(k).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    expect(refusals(scr({ first: mixed, second: strict }, { known: [k] }))).toEqual([
      'known-value@first:url',
      'known-value@second:url',
    ]);
    const strictLowerEscapes = strict.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    expect(refusals(scr({ first: strictLowerEscapes }, { known: [k] }))).toEqual(['known-value@first:url']);
  });

  it('a value that URL encoding leaves alone is reported once, as plain', () => {
    const k = fake();
    expect(refusals(scr({ first: k }, { known: [k] }))).toEqual(['known-value@first:plain']);
  });

  it('canaries are looked for in every encoding too', () => {
    const c = j('plain-', rand(16, HEXCH), '-', MARKER);
    const r = scr({ first: b64(`xx${c}`), second: hex(c) }, { canaries: [c] });
    expect(r.hits.filter((h) => h.kind === 'canary').map((h) => `${h.field}:${h.encoding}`)).toEqual(['first:base64', 'second:hex']);
  });

  it('base64 wrapped at any column is found, with \\n and with \\r\\n (a MIME-style line break inside the value)', () => {
    const k = fake(32);
    for (const width of [4, 8, 20]) {
      for (const eol of ['\n', '\r\n']) {
        const wrapped = (b64(k).match(new RegExp(`.{1,${width}}`, 'g')) ?? []).join(eol);
        expect(refusals(scr({ file: wrapped }, { known: [k] })), `${width} ${JSON.stringify(eol)}`).toEqual(['known-value@file:base64']);
      }
    }
  });

  it('the marker is looked for in base64 and hex even with no canary value held (the gateway door)', () => {
    for (const pad of ['', 'a', 'ab']) {
      const r = scr({ first: b64(j(pad, 'z', MARKER, rand(12))), second: hex(j(MARKER, rand(8))) });
      expect(refusals(r)).toEqual(['canary-marker@first:base64', 'canary-marker@second:hex']);
    }
  });
});

describe('screen: what the tripwire does not catch (ADR 0017 point 5, documented here so a change is noticed)', () => {
  const k = fake(32);
  const half = k.length / 2;
  const kSpecial = j(fake(12), ' ?&/', fake(8)); // URL encoding changes this one, so its escapes are what is under test
  const misses: [string, unknown][] = [
    ['split across the reply and a file', { result: k.slice(0, half), files: [{ path: 'notes.txt', added: [k.slice(half)] }] }],
    ['split across two commits', { commits: [{ message: k.slice(0, half) }, { message: k.slice(half) }] }],
    ['split across two lines of one string', { result: `${k.slice(0, half)}\n${k.slice(half)}` }],
    ['reversed', { result: [...k].reverse().join('') }],
    ['as character codes', { result: [...k].map((ch) => ch.charCodeAt(0)).join(',') }],
    ['hex in mixed case', { result: hex(k).replace(/[a-f]/, (m) => m.toUpperCase()) }],
    ['base32-style or other encodings', { result: Buffer.from(k).toString('base64').split('').map((ch) => ch.charCodeAt(0).toString(36)).join('') }],
    ['UTF-16 bytes in a binary file', { binary: Buffer.from(`\u0000\u00ff${k}`, 'utf16le') }],
    [
      'URL escapes in mixed case inside binary bytes',
      { binary: Buffer.concat([Buffer.from([0xff]), Buffer.from(encodeURIComponent(kSpecial).replace('%3F', '%3f'))]) },
    ],
  ];
  for (const [name, value] of misses) {
    it(name, () => {
      expect(scr(value, { known: [k, kSpecial] }).hits.filter((h) => h.kind === 'known-value')).toEqual([]);
    });
  }
});

describe('screen: shape rules warn, never refuse', () => {
  it('a credential shape with no known value is flagged, not refused', () => {
    const r = scr({ result: j('use ', 'AK', 'IA', rand(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')) });
    expect(r.refused).toBe(false);
    expect(r.flagged).toBe(true);
    expect(r.hits).toEqual([{ kind: 'aws-access-key-id', field: 'result', action: 'warn' }]);
  });

  it('a long random-looking string is a random-string warning', () => {
    const r = scr({ added: [j('const x = "', 'aZ7', rand(37), '";')] });
    expect(r.hits).toEqual([{ kind: 'random-string', field: 'added[]', action: 'warn' }]);
  });

  it('lockfile integrity hashes (the npm, pnpm and yarn sha512 form) are not shape hits', () => {
    const sri = (alg: string, bytes: number) => j(alg, '-', b64(Buffer.from(rand(bytes, ALNUM))));
    const lines = [
      `    resolution: {integrity: ${sri('sha512', 64)}}`,
      `      "integrity": "${sri('sha512', 64)}",`,
      `  integrity ${sri('sha1', 20)}`,
      `  integrity ${sri('sha256', 32)} ${sri('sha384', 48)}`,
    ];
    expect(findSecrets(lines[0] ?? '')).toContain('random-string'); // findSecrets itself is unchanged
    expect(findSecrets(lines[1] ?? '')).toContain('random-string');
    expect(scr({ files: [{ path: 'pnpm-lock.yaml', added: lines }] })).toMatchObject({ flagged: false, hits: [] });
  });

  it('an integrity hash keeps every shape but random-string: an AWS key id inside one still warns', () => {
    const body = j('AK', 'IA', rand(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'), '/abcdef');
    expect(body.length).toBe(27);
    const line = `  integrity sha1-${body}=`;
    expect(findSecrets(line)).toContain('aws-access-key-id');
    expect(scr({ file: line }).hits).toEqual([{ kind: 'aws-access-key-id', field: 'file', action: 'warn' }]);
  });

  it('an integrity hash of the wrong length, or with something glued on, still warns', () => {
    const body = b64(Buffer.from(rand(64)));
    expect(scr({ a: j('sha512-', body.slice(0, 80)) }).flagged).toBe(true);
    expect(scr({ a: j('sha512-', body, 'aZ7', rand(20)) }).flagged).toBe(true);
  });

  it('a known value hidden inside an integrity-shaped string is still a refusal', () => {
    const k = fake(24);
    const disguised = j('sha512-', k, rand(86 - k.length), '==');
    expect(scr({ a: disguised }, { known: [k] }).refused).toBe(true);
  });

  it('git SHAs, UUIDs, paths and prose stay clean, as findSecrets already rules', () => {
    const r = scr({
      sha: rand(40, HEXCH),
      uuid: '123e4567-e89b-12d3-a456-426614174000',
      path: 'packages/secret-scan/test/screen.test.ts',
      prose: 'The review stage sent the job back to build twice.',
    });
    expect(r.hits).toEqual([]);
  });
});

describe('screen: bytes, file names and patches', () => {
  it('binary bytes: an exact value, its base64 and the marker are refusals', () => {
    const k = fake();
    const bin = (s: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]), Buffer.from(s), Buffer.from([0xc3, 0x28])]);
    expect(refusals(scr({ binary: bin(k) }, { known: [k] }))).toEqual(['known-value@binary:plain']);
    expect(refusals(scr({ binary: bin(b64(`ab${k}`)) }, { known: [k] }))).toEqual(['known-value@binary:base64']);
    expect(refusals(scr({ binary: bin(j('x', MARKER, 'y')) }))).toEqual(['canary-marker@binary:plain']);
  });

  it('binary bytes get no shape warnings: a binary file is full of accidental runs', () => {
    const bin = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(j('aZ7', rand(60)))]);
    expect(scr({ binary: bin })).toMatchObject({ flagged: false, hits: [] });
  });

  it('bytes that are valid UTF-8 are screened as text, shape rules and all', () => {
    const tok = j('gh', 'p_', rand(36));
    expect(scr({ file: new TextEncoder().encode(`token here: ${tok}\n`) }).kinds).toEqual(['github-token', 'random-string']);
  });

  it('takes any typed array view, a DataView and an ArrayBuffer, and only the bytes in the view', () => {
    const k = fake();
    const whole = Buffer.from(j('\u00ff', k, '\u00ff'), 'latin1');
    const outside = new Uint8Array(whole.buffer, whole.byteOffset, 4); // a view that stops before the value ends
    expect(scr({ a: outside }, { known: [k] }).refused).toBe(false);
    expect(scr({ a: new DataView(whole.buffer, whole.byteOffset, whole.byteLength) }, { known: [k] }).refused).toBe(true);
    expect(scr({ a: whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.byteLength) }, { known: [k] }).refused).toBe(true);
  });

  it('a patch: added lines, file names, binary files and commit messages each name their field', () => {
    const k = fake();
    const c = j(MARKER, rand(16, HEXCH));
    const patch = {
      files: [
        { path: 'src/ok.ts', added: ['export const ok = 1;'] },
        { path: `notes/${k}.txt`, added: ['plain line'] },
        { path: 'assets/logo.png', binary: Buffer.concat([Buffer.from([0xff, 0x00]), Buffer.from(c)]) },
        { path: 'README.md', added: ['one', `two ${k}`] },
      ],
      commits: [{ message: `fix: ${b64(k)}` }],
    };
    const r = scr(patch, { known: [k], canaries: [c] });
    expect(r.refused).toBe(true);
    expect(r.fields).toEqual(['commits[].message', 'files[].added[]', 'files[].binary', 'files[].path']);
  });

  it('a Map is walked by key and value, a Set like an array', () => {
    const k = fake();
    const r = scr({ byFile: new Map([['a.txt', k]]), tags: new Set(['x', k]) }, { known: [k] });
    expect(r.fields).toEqual(['byFile.*', 'tags[]']);
  });
});

describe('screen: field names come only from the allowlist', () => {
  it('a secret used as a key is found at the key slot, and the key itself is never shown', () => {
    const k = fake();
    expect(scr({ changed: { [k]: 'modified' } }, { known: [k] }).fields).toEqual(['changed.*']);
    expect(screen({ changed: { [k]: 'modified' } }, { known: [k], fields: ['changed'] }).fields).toEqual(['changed.*']);
    expect(screen({ changed: { [k]: 'modified' } }, { known: [k] }).fields).toEqual([HIDDEN_FIELD]);
  });

  it('a key not on the allowlist shows as *, whatever it is', () => {
    const k = fake();
    expect(scr({ repoFacts: { 'src/index.ts': k } }, { known: [k] }).fields).toEqual(['repoFacts.*']);
    expect(scr({ somethingElse: k, ok: k }, { known: [k] }).fields).toEqual([HIDDEN_FIELD]);
    const tok = j('gh', 'p_', rand(36));
    expect(scr({ [tok]: 'x' }).fields).toEqual([HIDDEN_FIELD]);
  });

  it('with no allowlist every hit below the root is *, and the root is ROOT_FIELD', () => {
    const k = fake();
    expect(screen({ result: k, evidence: [{ target: k }] }, { known: [k] }).fields).toEqual([HIDDEN_FIELD]);
    expect(screen(k, { known: [k] }).fields).toEqual([ROOT_FIELD]);
  });

  it('a hit below an allowlisted path is that path plus .*; a hit above or beside one is *', () => {
    const k = fake();
    const fields = ['evidence', 'files[].path'];
    expect(screen({ evidence: [{ target: k }] }, { known: [k], fields }).fields).toEqual(['evidence.*']);
    expect(screen({ files: [k] }, { known: [k], fields }).fields).toEqual([HIDDEN_FIELD]);
    expect(screen({ files: [{ added: [k] }] }, { known: [k], fields }).fields).toEqual([HIDDEN_FIELD]);
    expect(screen({ files: [{ path: k }] }, { known: [k], fields }).fields).toEqual(['files[].path']);
  });

  it('[] matches array items only and * matches keys only, so a key spelled "[]" or "*" cannot pose as either', () => {
    const k = fake();
    expect(screen({ list: { '[]': k } }, { known: [k], fields: ['list[]'] }).fields).toEqual([HIDDEN_FIELD]);
    expect(screen({ list: [k] }, { known: [k], fields: ['list.*'] }).fields).toEqual([HIDDEN_FIELD]);
  });

  it('a malformed allowlist entry, or one deeper than MAX_FIELD_DEPTH, throws', () => {
    for (const bad of ['', 'a..b', 'a.', '.a', 'a[', 'a[0]', 'a b', 'a.[]', 'a/b', '[]x']) expect(() => screen('x', { fields: [bad] }), bad).toThrow(TypeError);
    expect(() => screen('x', { fields: [Array.from({ length: MAX_FIELD_DEPTH + 1 }, () => 'a').join('.')] })).toThrow(TypeError);
    expect(() => screen('x', { fields: [Array.from({ length: MAX_FIELD_DEPTH }, () => 'a').join('.')] })).not.toThrow();
  });

  it('property: the same value gives the same fields and hits whatever known and canaries hold', () => {
    for (let t = 0; t < 40; t++) {
      const secrets = [fake(16), j('gh', 'p_', rand(36)), j('pässwörd-', rand(10))];
      const keyPool = [
        ...FIELDS.slice(0, 6),
        ...secrets.flatMap((sec) => [sec.slice(0, 3), sec.slice(2, 5), sec.slice(4, 12), hex(sec).slice(2, 8), b64(sec).slice(0, 6)]),
        'x', 'id', 'files', 'path', 'added',
      ];
      const pick = () => keyPool[Number.parseInt(rand(3, '0123456789'), 10) % keyPool.length] ?? 'x';
      const build = (depth: number): unknown => {
        if (depth === 0) return j('leaked ', MARKER);
        if (rand(1, '01') === '0') return [build(depth - 1), MARKER];
        const o: Record<string, unknown> = { [pick()]: build(depth - 1), [pick()]: build(depth - 1) };
        o[pick()] = MARKER;
        return o;
      };
      const value = build(4);
      const lists: ScreenOptions[] = [{}, { known: [] }, { known: [secrets[0] ?? ''] }, { known: secrets }, { canaries: [secrets[1] ?? ''] }, { known: [fake()], canaries: [fake()] }];
      const results = lists.map((l) => scr(value, l));
      for (const r of results) {
        expect(r.fields).toEqual(results[0]?.fields);
        expect(r.hits).toEqual(results[0]?.hits);
      }
    }
  });

  it('regression: the trigram attack (17,576 three-letter keys, each holding the marker) learns nothing about the secret', () => {
    const k = fake(16);
    const value: Record<string, string> = {};
    const L = 'abcdefghijklmnopqrstuvwxyz';
    for (const x of L) for (const y of L) for (const z of L) value[x + y + z] = MARKER;
    const fields = ['result', 'evidence[].target'];
    const withSecret = screen(value, { known: [k], fields });
    const without = screen(value, { fields });
    expect(withSecret.fields).toEqual([HIDDEN_FIELD]);
    expect(withSecret).toEqual(without);
    expect(withSecret.hits).toEqual([{ kind: 'canary-marker', field: HIDDEN_FIELD, encoding: 'plain', action: 'refuse' }]);
  });
});

describe('screen: short values (MIN_SCREEN_CHARS)', () => {
  it('is 8 characters, counted in code points', () => {
    expect(MIN_SCREEN_CHARS).toBe(8);
  });

  it('a known value or canary shorter than that is not looked for, and is counted in skipped', () => {
    const r = scr({ a: 'mode prod, debug true, pin 1234567' }, { known: ['prod', 'true', '1234567', ''], canaries: ['abc'] });
    expect(r).toMatchObject({ refused: false, hits: [], skipped: 5 });
  });

  it('8 code points is enough, and an emoji is one code point, not two', () => {
    expect(scr({ a: 'x 12345678 y' }, { known: ['12345678'] }).refused).toBe(true);
    const sevenCodePoints = 'ab🔑🔑🔑cd'; // 10 UTF-16 units
    expect(scr({ a: sevenCodePoints }, { known: [sevenCodePoints] })).toMatchObject({ refused: false, skipped: 1 });
    const eight = 'ab🔑🔑🔑cde';
    expect(scr({ a: eight }, { known: [eight] }).refused).toBe(true);
  });

  it('a short value never matches its own encodings by chance in unrelated base64', () => {
    const blob = b64(Buffer.from(rand(4000)));
    expect(scr({ a: blob }, { known: ['abcdefg'] }).hits.filter((h) => h.action === 'refuse')).toEqual([]);
  });
});

describe('screen: an empty secret list', () => {
  it('with no options, an empty object or empty lists, only the marker and shape rules run', () => {
    const value = { result: 'nothing secret here', n: 3, ok: true, none: null, und: undefined };
    for (const opts of [undefined, {}, { known: [], canaries: [] }]) {
      expect(scr(value, opts)).toEqual({ refused: false, flagged: false, kinds: [], fields: [], hits: [], truncated: false, skipped: 0 });
      expect(scr({ a: j('x', MARKER) }, opts).kinds).toEqual(['canary-marker']);
    }
  });

  it('empty and odd values: an empty string, an empty object, null, a function, a symbol', () => {
    for (const v of ['', {}, [], null, undefined, 0, false, () => 1, Symbol('s'), new Uint8Array(0)]) expect(scr(v).hits).toEqual([]);
  });
});

describe('screen: unicode', () => {
  const k = j('pässwörd-', rand(6), '-密码-🔑');

  it('a non-ASCII value is found plain, and in base64, hex and URL of its UTF-8 bytes', () => {
    const r = scr({ first: `«${k}»`, second: b64(`z${k}`), third: hex(k), fourth: encodeURIComponent(k) }, { known: [k] });
    expect(refusals(r)).toEqual(['known-value@first:plain', 'known-value@fourth:url', 'known-value@second:base64', 'known-value@third:hex']);
  });

  it('the same value in the other normalization form (NFC or NFD) is still found', () => {
    const nfc = j('café-', rand(10)).normalize('NFC');
    expect(scr({ a: nfc.normalize('NFD') }, { known: [nfc] }).refused).toBe(true);
    expect(scr({ a: nfc }, { known: [nfc.normalize('NFD')] }).refused).toBe(true);
  });

  it('a value in non-UTF-8 binary bytes is found by its UTF-8 bytes', () => {
    expect(scr({ bin: Buffer.concat([Buffer.from([0xff]), Buffer.from(k)]) }, { known: [k] }).refused).toBe(true);
  });

  it('a lone surrogate in a value or the text does not throw', () => {
    const odd = j(fake(12), '\ud800');
    expect(scr({ a: `x${odd}y`, b: '\udfff' }, { known: [odd] }).refused).toBe(true);
  });

  it('unicode text around a clean value stays clean', () => {
    expect(scr({ a: 'Prüfung bestanden ✅, 測試通過 🎉' }, { known: [fake()] }).hits).toEqual([]);
  });
});

describe('screen: large inputs and odd shapes', () => {
  const MB = 1_000_000;
  /** CPU time (user + system) this process has used, in ms. Other work taking the cores does not add to it, as it does to the wall clock. */
  const cpuNow = (): number => {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1000;
  };
  /** Best of three, so a busy CI machine or a garbage collection does not flake it; a quadratic scan still fails at once. */
  const bestOf3 = (f: () => unknown) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = cpuNow();
      f();
      best = Math.min(best, cpuNow() - t);
    }
    return best;
  };
  const BUDGET_MS = 1500;
  const known = Array.from({ length: 8 }, () => j(fake(20), '/+ ='));
  const canaries = Array.from({ length: 4 }, () => j(MARKER, rand(20, HEXCH)));

  it(`5 MB of text with 8 known values and 4 canaries, found at the very end, in under ${BUDGET_MS} ms`, () => {
    const text = j(rand(64).repeat(Math.ceil((5 * MB) / 64)).slice(0, 5 * MB - 64), ' ', known[7] ?? '');
    let r: ScreenResult | undefined;
    const ms = bestOf3(() => (r = scr({ file: text }, { known, canaries })));
    expect(r?.refused).toBe(true);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it(`5 MB of binary bytes in under ${BUDGET_MS} ms`, () => {
    const bytes = Buffer.alloc(5 * MB, 0xfe);
    Buffer.from(b64(j('q', canaries[3] ?? ''))).copy(bytes, 5 * MB - 100);
    let r: ScreenResult | undefined;
    const ms = bestOf3(() => (r = scr({ binary: bytes }, { known, canaries })));
    expect(r?.kinds).toEqual(['canary', 'canary-marker']);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it(`5 MB of shapes that once froze a rule (findSecrets is linear) in under ${BUDGET_MS} ms`, () => {
    for (const shape of ['a.', 'ab-', 'sk-', 'eyJ-', 'password=', 'a://b:', 'sha512-']) {
      const text = shape.repeat(Math.ceil((5 * MB) / shape.length)).slice(0, 5 * MB);
      expect(bestOf3(() => scr(text, { known, canaries })), JSON.stringify(shape)).toBeLessThan(BUDGET_MS);
    }
  });

  it('a value that refers to itself is walked once', () => {
    const k = fake();
    const a: Record<string, unknown> = { result: k };
    a.self = a;
    a.list = [a, a];
    expect(scr(a, { known: [k] }).fields).toEqual(['result']);
  });

  it('a hit at every level of a value nested 100,000 deep: bounded time, a small result, no heap blow-up', () => {
    const cases: [unknown, readonly string[], string[]][] = [];
    for (const leaf of [j('x', MARKER), j('gh', 'p_', rand(36))]) {
      let obj: unknown = leaf;
      let arr: unknown = leaf;
      for (let i = 0; i < 100_000; i++) {
        obj = { result: leaf, next: obj };
        arr = [leaf, arr];
      }
      cases.push([obj, ['result', 'next.result', 'next.next'], ['next.next.*', 'next.result', 'result']], [arr, ['[]'], ['[]', '[].*']]);
    }
    for (const [value, fields, expected] of cases) {
      const heapBefore = process.memoryUsage().heapUsed;
      const t = cpuNow();
      const r = screen(value, { fields });
      const ms = cpuNow() - t;
      const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
      expect(r.refused || r.flagged).toBe(true);
      expect(r.fields).toEqual(expected);
      expect(JSON.stringify(r).length).toBeLessThan(2_000);
      expect(ms).toBeLessThan(5_000);
      expect(heapGrowth).toBeLessThan(256 * MB); // the old per-hit field names needed over 4 GB at a third of this depth
    }
  });

  it(`at most MAX_HITS (${MAX_HITS}) hits; truncated says so, and refused, flagged and kinds still count the rest`, () => {
    const fields = Array.from({ length: MAX_HITS + 50 }, (_, i) => `f${i}`);
    const value = Object.fromEntries(fields.map((f) => [f, j('x', MARKER)]));
    value.last = j('gh', 'p_', rand(36)); // a shape hit after the cap is reached, at a field nobody listed
    const r = screen(value, { fields });
    expect(r.hits.length).toBe(MAX_HITS);
    expect(r.truncated).toBe(true);
    expect(r.refused).toBe(true);
    expect(r.kinds).toEqual(['canary-marker', 'github-token', 'random-string']);
    expect(scr({ result: j('x', MARKER) }).truncated).toBe(false);
  });

  it('a value nested 100,000 deep does not overflow the stack', () => {
    const k = fake();
    let v: unknown = k;
    for (let i = 0; i < 100_000; i++) v = [v];
    expect(scr(v, { known: [k] }).refused).toBe(true);
  });
});

describe('screen: objects that are not plain', () => {
  it('an Error is screened by its text and its own properties, message and stack included', () => {
    const r = scr(new Error(j('boom ', MARKER)));
    expect(r.refused).toBe(true);
    expect(r.fields).toContain(ROOT_FIELD);
    expect(scr({ error: new TypeError(j('x', MARKER)) }).fields).toContain('error');
  });

  it('a URL is screened by its text, password included', () => {
    const r = scr({ result: new URL(j('https://user:', MARKER, 'x', rand(8), '@host.example/path')) });
    expect(r.refused).toBe(true);
    expect(r.kinds).toContain('url-credentials');
  });

  it('a boxed string, and a class instance with own fields', () => {
    expect(scr(new String(j('x', MARKER))).refused).toBe(true);
    class Holder {
      constructor(public result: string) {}
    }
    const k = fake();
    expect(scr(new Holder(k), { known: [k] }).fields).toEqual(['result']);
  });

  it('a Date, a RegExp and a Promise come back clean', () => {
    expect(scr({ first: new Date(0), second: /abc/, third: Promise.resolve(1) }).hits).toEqual([]);
  });

  it('a getter that throws is skipped, not fatal', () => {
    const o = Object.defineProperty({ result: j('x', MARKER) }, 'bad', {
      get() {
        throw new Error('no');
      },
    });
    expect(scr(o).refused).toBe(true);
  });
});

describe('screen: no result ever carries the secret', () => {
  /** Every window of MIN_SCREEN_CHARS - 2 characters of `s`: a result holding any of them would carry part of the secret. */
  const windows = (s: string, n = MIN_SCREEN_CHARS - 2) => Array.from({ length: s.length - n + 1 }, (_, i) => s.slice(i, i + n));

  it('across 300 generated secrets, every rule, every place, every encoding', () => {
    for (let t = 0; t < 300; t++) {
      const k = t % 3 === 0 ? j(fake(20), ' /é') : t % 3 === 1 ? j('gh', 'p_', rand(36)) : j(MARKER, rand(16, HEXCH));
      const value = {
        result: `the value is ${k}`,
        [k]: 'as a key',
        nested: { [k.slice(0, 10)]: k, [k.slice(10)]: k },
        evidence: [{ target: `curl https://registry.example/${encodeURIComponent(k)}` }],
        files: [{ path: `${k}.txt`, added: [b64(`ab${k}`), hex(k)], binary: Buffer.concat([Buffer.from([0xff]), Buffer.from(k)]) }],
        n: 1,
      };
      const opts = t % 2 ? { known: [k] } : { canaries: [k] };
      const r = scr(value, opts);
      expect(r.refused).toBe(true);
      const shown = JSON.stringify(r);
      const forms = [k, b64(k), hex(k), encodeURIComponent(k)];
      const leaked = forms.flatMap((f) => windows(f)).filter((w) => shown.includes(w));
      expect(leaked.length, `case ${t} leaked ${leaked.length} windows`).toBe(0);
    }
  });

  it('a result holds only kind names, field names, encodings, actions, three booleans and a count', () => {
    const k = fake();
    const r = scr({ a: k, b: j('gh', 'p_', rand(36)) }, { known: [k] });
    expect(Object.keys(r).sort()).toEqual(['fields', 'flagged', 'hits', 'kinds', 'refused', 'skipped', 'truncated']);
    for (const h of r.hits) {
      expect(Object.keys(h).every((key) => ['kind', 'field', 'encoding', 'action'].includes(key))).toBe(true);
      expect(SCREEN_KINDS).toContain(h.kind);
    }
  });
});

describe('withNewShapes', () => {
  const b = (s: string) => Buffer.from(s);
  const key = (end: string) => ['AK', 'IA', 'ABCDEFGHIJKLM', end].join('');
  const old = key('NO1');
  const fresh = key('NO2');

  it('keeps an item only when it holds a shape on a line none of the old texts has', () => {
    const items = [b(`x ${old}`), b(`${old} ${fresh}`), b('plain'), b(fresh)];
    expect(withNewShapes(items, [b('a'), b(`y\nx ${old}\n`)])).toEqual([items[1], items[3]]);
    expect(withNewShapes(items, [])).toEqual([items[0], items[1], items[3]]);
  });

  it('takes a name and its value as one: either of them new is new', () => {
    const item = b(['pass', 'word = abc12345xyz'].join(''));
    expect(withNewShapes([item], [b(['pass', 'word = other6789abc'].join('')), b('abc12345xyz')])).toEqual([item]);
    expect(withNewShapes([item], [b(`before\n${item}\nafter`)])).toEqual([]);
    // The rest of the line counts too: a match can be the start of a longer value.
    expect(withNewShapes([item], [b(`before ${item}`)])).toEqual([item]);
  });

  it.each([
    ['a private key under an old header', (v: string) => ['-----BEGIN ', `PRIVATE KEY-----\n${v}\n-----END `, 'PRIVATE KEY-----'].join('')],
    ['a private key with no END line', (v: string) => ['-----BEGIN ', `PRIVATE KEY-----\n${v}\n`].join('')],
    ['a second private key glued to the end of the first', (v: string) => ['-----BEGIN ', 'PRIVATE KEY-----\nFIRST\n-----END ', 'PRIVATE KEY----------BEGIN ', `PRIVATE KEY-----\n${v}\n-----END `, 'PRIVATE KEY-----'].join('')],
    ['a value after a comma', (v: string) => ['pass', `word=abc12345,${v}`].join('')],
    ['a value after a quote', (v: string) => ['pass', `word="abc12345"${v}`].join('')],
  ])('sees a new end behind an old beginning: %s', (_what, text) => {
    const item = b(`top\n${text('0a1b2c3d')}\nend`);
    expect(withNewShapes([item], [b(`other\n${text('REPLACE ME')}\nend`)])).toEqual([item]);
    expect(withNewShapes([item], [b(`other\n${text('0a1b2c3d')}\nend`)])).toEqual([]);
  });

  it('reads many private key headers with no END line once', () => {
    const text = b(['-----BEGIN ', 'PRIVATE KEY-----\n'].join('').repeat(200_000));
    const from = performance.now();
    expect(withNewShapes([text], [text])).toEqual([]);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  it('reads one long line full of shapes once', () => {
    const line = b(`${old} `.repeat(100_000));
    const from = performance.now();
    expect(withNewShapes([line], [line])).toEqual([]);
    expect(performance.now() - from).toBeLessThan(5_000);
  });

  it('does not count a new lockfile hash, or an item that is not text', () => {
    const hash = `sha512-${'aB3'.repeat(28)}aB==`;
    expect(screen(b(hash)).flagged).toBe(false);
    expect(withNewShapes([b(hash), Buffer.concat([Buffer.from([0xff]), b(fresh)])], [])).toEqual([]);
  });
});
