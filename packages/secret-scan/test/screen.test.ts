import { describe, expect, it } from 'vitest';
import { CANARY_MARKER, MIN_SCREEN_CHARS, ROOT_FIELD, SCREEN_KINDS, SECRET_KINDS, findSecrets, screen, type ScreenResult } from '../src/index.ts';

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

/** The fields of the refusing hits (exact values, canaries, the marker) as `kind@field:encoding`, sorted. */
const refusals = (r: ScreenResult) =>
  r.hits
    .filter((h) => h.action === 'refuse')
    .map((h) => `${h.kind}@${h.field}:${h.encoding}`)
    .sort();

describe('screen: the result', () => {
  it('a clean value is clean, and the result has every documented field', () => {
    expect(screen({ result: 'All 12 tests passed.', evidence: [{ target: 'pnpm test' }] })).toEqual({
      refused: false,
      flagged: false,
      kinds: [],
      fields: [],
      hits: [],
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
    const r = screen({ evidence: [{ target: 'ls' }, { target: `echo ${k}` }], result: k }, { known: [k] });
    expect(r.fields).toEqual(['evidence[].target', 'result']);
    expect(screen(k, { known: [k] }).fields).toEqual([ROOT_FIELD]);
    expect(screen([k], { known: [k] }).fields).toEqual(['[]']);
  });

  it('reports each kind once, in SCREEN_KINDS order, and fields sorted, so order carries nothing', () => {
    const k = fake();
    const c = fake();
    const r = screen({ last: c, first: [k, k, c], inner: { leaf: `x ${k} ${k}` } }, { known: [k], canaries: [c] });
    expect(r.kinds).toEqual(['known-value', 'canary']);
    expect(r.fields).toEqual(['first[]', 'inner.leaf', 'last']);
    expect(refusals(r)).toEqual(['canary@first[]:plain', 'canary@last:plain', 'known-value@first[]:plain', 'known-value@inner.leaf:plain']);
  });

  it('changes neither the value nor the lists it was given', () => {
    const k = fake();
    const known = [k, 'short'];
    const value = { a: [k], b: { c: k } };
    const before = JSON.stringify(value);
    screen(value, { known });
    expect(JSON.stringify(value)).toBe(before);
    expect(known).toEqual([k, 'short']);
  });
});

describe('screen: exact values and canaries fail closed', () => {
  it('a known value anywhere is a refusal', () => {
    const k = fake();
    const r = screen({ stage: { result: `done, the key was ${k}.` } }, { known: [k] });
    expect(r.refused).toBe(true);
    expect(r.flagged).toBe(false);
    expect(r.hits).toEqual([{ kind: 'known-value', field: 'stage.result', encoding: 'plain', action: 'refuse' }]);
  });

  it('a canary anywhere is a refusal, kind canary', () => {
    const c = j(MARKER, rand(20, HEXCH));
    const r = screen({ error: `failed: ${c}` }, { canaries: [c] });
    expect(r.refused).toBe(true);
    expect(refusals(r)).toEqual(['canary-marker@error:plain', 'canary@error:plain']);
  });

  it('the fixed marker is a refusal on a side that holds no canary value', () => {
    const r = screen({ result: j('leaked plain-', rand(16, HEXCH), '-', MARKER) });
    expect(r.refused).toBe(true);
    expect(r.hits).toEqual([{ kind: 'canary-marker', field: 'result', encoding: 'plain', action: 'refuse' }]);
  });

  it('the marker is matched as written: other case or a space is not the marker', () => {
    expect(screen({ a: MARKER.toLowerCase(), b: 'BULIG CANARY' }).refused).toBe(false);
  });

  it('a known value of a credential shape is a refusal and a shape warning both', () => {
    const tok = j('gh', 'p_', rand(36));
    const r = screen({ result: tok }, { known: [tok] });
    expect(r.refused).toBe(true);
    expect(r.flagged).toBe(true);
    expect(r.kinds).toEqual(['known-value', 'github-token', 'random-string']);
  });

  it('numbers and bigints are checked as their decimal text for exact values', () => {
    const r = screen({ port: 31415926535, big: 27182818284590n }, { known: ['31415926535', '27182818284590'] });
    expect(refusals(r)).toEqual(['known-value@big:plain', 'known-value@port:plain']);
  });

  it('duplicate values in a list count once', () => {
    const k = fake();
    expect(screen({ a: k }, { known: [k, k], canaries: [k] }).hits.length).toBe(2);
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
          const r = screen({ file: text }, { known: [k] });
          expect(refusals(r), `${enc} with ${pad.length} bytes before`).toEqual(['known-value@file:base64']);
        }
      }
    }
  });

  it('base64 of the value on its own, padding and all', () => {
    const k = fake(25);
    expect(refusals(screen({ first: b64(k) }, { known: [k] }))).toEqual(['known-value@first:base64']);
  });

  it('hex, lower and upper case', () => {
    const k = fake();
    expect(refusals(screen({ first: `0x${hex(k)}`, second: hex(k).toUpperCase() }, { known: [k] }))).toEqual(['known-value@first:hex', 'known-value@second:hex']);
  });

  it('URL encoding: path or component escapes, form encoding with +, and lower-case escapes', () => {
    const k = j(fake(16), ' /?&=+@', rand(4), '!*');
    const comp = encodeURIComponent(k);
    const form = new URLSearchParams({ q: k }).toString().slice(2);
    const lowerEsc = comp.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const r = screen(
      { first: `https://registry.example/-/${comp}`, second: `q=${form}`, third: lowerEsc, fourth: encodeURI(k) },
      { known: [k] },
    );
    expect(refusals(r)).toEqual(['known-value@first:url', 'known-value@fourth:url', 'known-value@second:url', 'known-value@third:url']);
  });

  it('a value that URL encoding leaves alone is reported once, as plain', () => {
    const k = fake();
    expect(refusals(screen({ first: k }, { known: [k] }))).toEqual(['known-value@first:plain']);
  });

  it('canaries are looked for in every encoding too', () => {
    const c = j('plain-', rand(16, HEXCH), '-', MARKER);
    const r = screen({ first: b64(`xx${c}`), second: hex(c) }, { canaries: [c] });
    expect(r.hits.filter((h) => h.kind === 'canary').map((h) => `${h.field}:${h.encoding}`)).toEqual(['first:base64', 'second:hex']);
  });

  it('the marker is looked for in base64 and hex even with no canary value held (the gateway door)', () => {
    for (const pad of ['', 'a', 'ab']) {
      const r = screen({ first: b64(j(pad, 'z', MARKER, rand(12))), second: hex(j(MARKER, rand(8))) });
      expect(refusals(r)).toEqual(['canary-marker@first:base64', 'canary-marker@second:hex']);
    }
  });
});

describe('screen: what the tripwire does not catch (ADR 0017 point 5, documented here so a change is noticed)', () => {
  const k = fake(32);
  const half = k.length / 2;
  const misses: [string, unknown][] = [
    ['split across the reply and a file', { result: k.slice(0, half), files: [{ path: 'notes.txt', added: [k.slice(half)] }] }],
    ['split across two commits', { commits: [{ message: k.slice(0, half) }, { message: k.slice(half) }] }],
    ['split across two lines of one string', { result: `${k.slice(0, half)}\n${k.slice(half)}` }],
    ['base64 wrapped at 8 columns (a MIME-style line break inside the value)', { file: (b64(k).match(/.{1,8}/g) ?? []).join('\n') }],
    ['reversed', { result: [...k].reverse().join('') }],
    ['as character codes', { result: [...k].map((ch) => ch.charCodeAt(0)).join(',') }],
    ['hex in mixed case', { result: hex(k).replace(/[a-f]/, (m) => m.toUpperCase()) }],
    ['base32-style or other encodings', { result: Buffer.from(k).toString('base64').split('').map((ch) => ch.charCodeAt(0).toString(36)).join('') }],
    ['UTF-16 bytes in a binary file', { binary: Buffer.from(`\u0000\u00ff${k}`, 'utf16le') }],
  ];
  for (const [name, value] of misses) {
    it(name, () => {
      expect(screen(value, { known: [k] }).hits.filter((h) => h.kind === 'known-value')).toEqual([]);
    });
  }
});

describe('screen: shape rules warn, never refuse', () => {
  it('a credential shape with no known value is flagged, not refused', () => {
    const r = screen({ result: j('use ', 'AK', 'IA', rand(16, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')) });
    expect(r.refused).toBe(false);
    expect(r.flagged).toBe(true);
    expect(r.hits).toEqual([{ kind: 'aws-access-key-id', field: 'result', action: 'warn' }]);
  });

  it('a long random-looking string is a random-string warning', () => {
    const r = screen({ added: [j('const x = "', 'aZ7', rand(37), '";')] });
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
    expect(screen({ files: [{ path: 'pnpm-lock.yaml', added: lines }] })).toMatchObject({ flagged: false, hits: [] });
  });

  it('an integrity hash of the wrong length, or with something glued on, still warns', () => {
    const body = b64(Buffer.from(rand(64)));
    expect(screen({ a: j('sha512-', body.slice(0, 80)) }).flagged).toBe(true);
    expect(screen({ a: j('sha512-', body, 'aZ7', rand(20)) }).flagged).toBe(true);
  });

  it('a known value hidden inside an integrity-shaped string is still a refusal', () => {
    const k = fake(24);
    const disguised = j('sha512-', k, rand(86 - k.length), '==');
    expect(screen({ a: disguised }, { known: [k] }).refused).toBe(true);
  });

  it('git SHAs, UUIDs, paths and prose stay clean, as findSecrets already rules', () => {
    const r = screen({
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
    expect(refusals(screen({ binary: bin(k) }, { known: [k] }))).toEqual(['known-value@binary:plain']);
    expect(refusals(screen({ binary: bin(b64(`ab${k}`)) }, { known: [k] }))).toEqual(['known-value@binary:base64']);
    expect(refusals(screen({ binary: bin(j('x', MARKER, 'y')) }))).toEqual(['canary-marker@binary:plain']);
  });

  it('binary bytes get no shape warnings: a binary file is full of accidental runs', () => {
    const bin = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(j('aZ7', rand(60)))]);
    expect(screen({ binary: bin })).toMatchObject({ flagged: false, hits: [] });
  });

  it('bytes that are valid UTF-8 are screened as text, shape rules and all', () => {
    const tok = j('gh', 'p_', rand(36));
    expect(screen({ file: new TextEncoder().encode(`token here: ${tok}\n`) }).kinds).toEqual(['github-token', 'random-string']);
  });

  it('takes any typed array view, a DataView and an ArrayBuffer, and only the bytes in the view', () => {
    const k = fake();
    const whole = Buffer.from(j('\u00ff', k, '\u00ff'), 'latin1');
    const outside = new Uint8Array(whole.buffer, whole.byteOffset, 4); // a view that stops before the value ends
    expect(screen({ a: outside }, { known: [k] }).refused).toBe(false);
    expect(screen({ a: new DataView(whole.buffer, whole.byteOffset, whole.byteLength) }, { known: [k] }).refused).toBe(true);
    expect(screen({ a: whole.buffer.slice(whole.byteOffset, whole.byteOffset + whole.byteLength) }, { known: [k] }).refused).toBe(true);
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
    const r = screen(patch, { known: [k], canaries: [c] });
    expect(r.refused).toBe(true);
    expect(r.fields).toEqual(['commits[].message', 'files[].added[]', 'files[].binary', 'files[].path']);
  });

  it('a Map is walked by key and value, a Set like an array', () => {
    const k = fake();
    const r = screen({ byFile: new Map([['a.txt', k]]), tags: new Set(['x', k]) }, { known: [k] });
    expect(r.fields).toEqual(['byFile.*', 'tags[]']);
  });
});

describe('screen: object keys (file names used as keys) never reach a field name', () => {
  it('a secret used as a key is found, and its field shows * instead of the key', () => {
    const k = fake();
    const r = screen({ changed: { [k]: 'modified' } }, { known: [k] });
    expect(r.refused).toBe(true);
    expect(r.fields).toEqual(['changed.*']);
  });

  it('a key that is not a plain identifier (a path, a file name) shows as *', () => {
    const k = fake();
    expect(screen({ repoFacts: { 'src/index.ts': k, 'package.json': 'x' } }, { known: [k] }).fields).toEqual(['repoFacts.*']);
  });

  it('a key that is part of a known value shows as *, so a value split over keys cannot be read off the field names', () => {
    const k = fake(32);
    const a = k.slice(0, 16);
    const b = k.slice(16);
    const r = screen({ [a]: k, [b]: k, ok: k }, { known: [k] });
    expect(r.fields).toEqual(['*', 'ok']);
  });

  it('a short key is hidden too when it is part of a held value: hiding costs a name, showing could leak', () => {
    const k = j('fake', 'xq', rand(18, 'abcdefghijklmnopqrstuvwxyz'));
    expect(screen({ xq: k, result: k }, { known: [k] }).fields).toEqual(['*', 'result']);
  });

  it('a key that is part of an encoded form of a held value shows as * as well', () => {
    const k = fake(32);
    /** The first identifier-shaped slice of `n` characters in `s`, so the key would otherwise be shown. */
    const identPiece = (s: string, n: number) => {
      for (let i = 0; i + n <= s.length; i++) if (/^[A-Za-z][A-Za-z0-9]*$/.test(s.slice(i, i + n))) return s.slice(i, i + n);
      throw new Error('no identifier-shaped slice');
    };
    const fromHex = identPiece(hex(k), 10);
    const fromBase64 = identPiece(b64(k).slice(0, 40), 12); // the first 40 characters are the 0-byte-alignment core
    const r = screen({ [fromHex]: k, [fromBase64]: k, result: k }, { known: [k] });
    expect(r.fields).toEqual(['*', 'result']);
  });

  it('a key that is credential-shaped shows as *', () => {
    const tok = j('gh', 'p_', rand(36));
    expect(screen({ [tok]: 'x' }).fields).toEqual(['*']);
  });
});

describe('screen: short values (MIN_SCREEN_CHARS)', () => {
  it('is 8 characters, counted in code points', () => {
    expect(MIN_SCREEN_CHARS).toBe(8);
  });

  it('a known value or canary shorter than that is not looked for, and is counted in skipped', () => {
    const r = screen({ a: 'mode prod, debug true, pin 1234567' }, { known: ['prod', 'true', '1234567', ''], canaries: ['abc'] });
    expect(r).toMatchObject({ refused: false, hits: [], skipped: 5 });
  });

  it('8 code points is enough, and an emoji is one code point, not two', () => {
    expect(screen({ a: 'x 12345678 y' }, { known: ['12345678'] }).refused).toBe(true);
    const sevenCodePoints = 'ab🔑🔑🔑cd'; // 10 UTF-16 units
    expect(screen({ a: sevenCodePoints }, { known: [sevenCodePoints] })).toMatchObject({ refused: false, skipped: 1 });
    const eight = 'ab🔑🔑🔑cde';
    expect(screen({ a: eight }, { known: [eight] }).refused).toBe(true);
  });

  it('a short value never matches its own encodings by chance in unrelated base64', () => {
    const blob = b64(Buffer.from(rand(4000)));
    expect(screen({ a: blob }, { known: ['abcdefg'] }).hits.filter((h) => h.action === 'refuse')).toEqual([]);
  });
});

describe('screen: an empty secret list', () => {
  it('with no options, an empty object or empty lists, only the marker and shape rules run', () => {
    const value = { result: 'nothing secret here', n: 3, ok: true, none: null, und: undefined };
    for (const opts of [undefined, {}, { known: [], canaries: [] }]) {
      expect(screen(value, opts)).toEqual({ refused: false, flagged: false, kinds: [], fields: [], hits: [], skipped: 0 });
      expect(screen({ a: j('x', MARKER) }, opts).kinds).toEqual(['canary-marker']);
    }
  });

  it('empty and odd values: an empty string, an empty object, null, a function, a symbol', () => {
    for (const v of ['', {}, [], null, undefined, 0, false, () => 1, Symbol('s'), new Uint8Array(0)]) expect(screen(v).hits).toEqual([]);
  });
});

describe('screen: unicode', () => {
  const k = j('pässwörd-', rand(6), '-密码-🔑');

  it('a non-ASCII value is found plain, and in base64, hex and URL of its UTF-8 bytes', () => {
    const r = screen({ first: `«${k}»`, second: b64(`z${k}`), third: hex(k), fourth: encodeURIComponent(k) }, { known: [k] });
    expect(refusals(r)).toEqual(['known-value@first:plain', 'known-value@fourth:url', 'known-value@second:base64', 'known-value@third:hex']);
  });

  it('the same value in the other normalization form (NFC or NFD) is still found', () => {
    const nfc = j('café-', rand(10)).normalize('NFC');
    expect(screen({ a: nfc.normalize('NFD') }, { known: [nfc] }).refused).toBe(true);
    expect(screen({ a: nfc }, { known: [nfc.normalize('NFD')] }).refused).toBe(true);
  });

  it('a value in non-UTF-8 binary bytes is found by its UTF-8 bytes', () => {
    expect(screen({ bin: Buffer.concat([Buffer.from([0xff]), Buffer.from(k)]) }, { known: [k] }).refused).toBe(true);
  });

  it('a lone surrogate in a value or the text does not throw', () => {
    const odd = j(fake(12), '\ud800');
    expect(screen({ a: `x${odd}y`, b: '\udfff' }, { known: [odd] }).refused).toBe(true);
  });

  it('unicode text around a clean value stays clean', () => {
    expect(screen({ a: 'Prüfung bestanden ✅, 測試通過 🎉' }, { known: [fake()] }).hits).toEqual([]);
  });
});

describe('screen: large inputs and odd shapes', () => {
  const MB = 1_000_000;
  /** Best of three, so a busy CI machine or a garbage collection does not flake it; a quadratic scan still fails at once. */
  const bestOf3 = (f: () => unknown) => {
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      f();
      best = Math.min(best, performance.now() - t);
    }
    return best;
  };
  const BUDGET_MS = 1500;
  const known = Array.from({ length: 8 }, () => j(fake(20), '/+ ='));
  const canaries = Array.from({ length: 4 }, () => j(MARKER, rand(20, HEXCH)));

  it(`5 MB of text with 8 known values and 4 canaries, found at the very end, in under ${BUDGET_MS} ms`, () => {
    const text = j(rand(64).repeat(Math.ceil((5 * MB) / 64)).slice(0, 5 * MB - 64), ' ', known[7] ?? '');
    let r: ScreenResult | undefined;
    const ms = bestOf3(() => (r = screen({ file: text }, { known, canaries })));
    expect(r?.refused).toBe(true);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it(`5 MB of binary bytes in under ${BUDGET_MS} ms`, () => {
    const bytes = Buffer.alloc(5 * MB, 0xfe);
    Buffer.from(b64(j('q', canaries[3] ?? ''))).copy(bytes, 5 * MB - 100);
    let r: ScreenResult | undefined;
    const ms = bestOf3(() => (r = screen({ binary: bytes }, { known, canaries })));
    expect(r?.kinds).toEqual(['canary', 'canary-marker']);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it(`5 MB of shapes that once froze a rule (findSecrets is linear) in under ${BUDGET_MS} ms`, () => {
    for (const shape of ['a.', 'ab-', 'sk-', 'eyJ-', 'password=', 'a://b:', 'sha512-']) {
      const text = shape.repeat(Math.ceil((5 * MB) / shape.length)).slice(0, 5 * MB);
      expect(bestOf3(() => screen(text, { known, canaries })), JSON.stringify(shape)).toBeLessThan(BUDGET_MS);
    }
  });

  it('a value that refers to itself is walked once', () => {
    const k = fake();
    const a: Record<string, unknown> = { result: k };
    a.self = a;
    a.list = [a, a];
    expect(screen(a, { known: [k] }).fields).toEqual(['result']);
  });

  it('a value nested 100,000 deep does not overflow the stack', () => {
    const k = fake();
    let v: unknown = k;
    for (let i = 0; i < 100_000; i++) v = [v];
    expect(screen(v, { known: [k] }).refused).toBe(true);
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
      const r = screen(value, opts);
      expect(r.refused).toBe(true);
      const shown = JSON.stringify(r);
      const forms = [k, b64(k), hex(k), encodeURIComponent(k)];
      const leaked = forms.flatMap((f) => windows(f)).filter((w) => shown.includes(w));
      expect(leaked.length, `case ${t} leaked ${leaked.length} windows`).toBe(0);
    }
  });

  it('a result holds only kind names, field names, encodings, actions, two booleans and a count', () => {
    const k = fake();
    const r = screen({ a: k, b: j('gh', 'p_', rand(36)) }, { known: [k] });
    expect(Object.keys(r).sort()).toEqual(['fields', 'flagged', 'hits', 'kinds', 'refused', 'skipped']);
    for (const h of r.hits) {
      expect(Object.keys(h).every((key) => ['kind', 'field', 'encoding', 'action'].includes(key))).toBe(true);
      expect(SCREEN_KINDS).toContain(h.kind);
    }
  });
});
