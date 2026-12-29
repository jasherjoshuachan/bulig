import { describe, expect, it } from 'vitest';
import { BLANK, CANARY_MARKER, UNCHECKED_TEXT, GATEWAY_RESULT_FIELDS, STAGE_RESULT_FIELDS, blankOutput, mergeNotes, parseScreenNote, refusalsOf, screen, type ScreenNote } from '../src/index.ts';

// Built from pieces and at run time, so no value in this file is a secret and none trips a screen run over this repo.
const TOKEN = ['bot', '4815162342', ['AAH', 'f1rstSecr3tValueXyz', 'Q9'].join('')].join(':');
const CANARY = ['plain', 'canary', 'value', '4f2a9c'].join('-');

/** CPU time (user + system) this process has used, in ms. Other work taking the cores does not add to it, as it does to the wall clock. */
const cpuNow = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

describe('blankOutput: the output door blanks hits in place', () => {
  const held = { known: [TOKEN], canaries: [CANARY] };

  it('returns text with no hit as the very same string', () => {
    for (const text of ['', 'PR opened: https://example.invalid/pull/7', 'VERDICT: PASS\nSCOPE: src/a.ts', 'a line with a sha 0123456789abcdef0123456789abcdef01234567']) {
      const r = blankOutput(text, held);
      expect(r).toEqual({ text, blanked: false, unchecked: false });
      expect(r.text).toBe(text);
    }
  });

  it('blanks a held value and a canary exactly where they are, and keeps the rest', () => {
    expect(blankOutput(`sent with ${TOKEN} ok`, held).text).toBe(`sent with ${BLANK} ok`);
    expect(blankOutput(`${CANARY}\nsecond ${CANARY}`, held)).toEqual({ text: `${BLANK}\nsecond ${BLANK}`, blanked: true, unchecked: false });
  });

  it('blanks them written in base64, hex and URL encoding too', () => {
    const forms = [
      Buffer.from(`x:${TOKEN}`).toString('base64'),
      Buffer.from(TOKEN).toString('hex'),
      encodeURIComponent(TOKEN),
      encodeURIComponent(TOKEN).replace(/%3A/g, '%3a'),
    ];
    for (const f of forms) {
      const r = blankOutput(`see ${f} end`, held);
      expect(r.blanked, f.slice(0, 10)).toBe(true);
      expect(r.text).not.toContain(f.slice(4, 20));
      expect(r.text.startsWith('see ') && r.text.endsWith(' end')).toBe(true);
    }
  });

  it('blanks the canary marker with the run of characters around it, which is the canary as it was written', () => {
    const value = `ghp_${CANARY_MARKER}Qz7abcdefghijklmnopqrstuvwxyz0123456789`;
    // The comma after the value is part of the unbroken run, so it goes too: a blank costs a character, a leak costs the secret.
    expect(blankOutput(`token is ${value}, said the model`, held).text).toBe(`token is ${BLANK} said the model`);
  });

  it('a marker in the middle of a word blanks the whole word, and stops at a space or a line break', () => {
    expect(blankOutput(`a x${CANARY_MARKER}y b`).text).toBe(`a ${BLANK} b`);
    expect(blankOutput(`first\n${CANARY_MARKER}-and-more\nlast`).text).toBe(`first\n${BLANK}\nlast`);
  });

  it('a marker written in base64 or hex is blanked too', () => {
    expect(blankOutput(`x ${Buffer.from(CANARY_MARKER).toString('hex')} y`).blanked).toBe(true);
    expect(blankOutput(`x ${Buffer.from(`k=${CANARY_MARKER}`).toString('base64')} y`).blanked).toBe(true);
  });

  it('does not run the shape rules: a JWT-shaped string, a hash and a long path are the person’s words', () => {
    const jwt = ['eyJhbGciOiJub25lIn0', 'eyJzdWIiOiJ4eXp6eSIsIm5hbWUiOiJBYmMifQ', 'c2lnbmF0dXJlMTIzNDU2'].join('.');
    const text = `jwt ${jwt}\nsha512-${'A'.repeat(86)}==\n${'packages/'.repeat(6)}x.ts`;
    expect(blankOutput(text, held)).toEqual({ text, blanked: false, unchecked: false });
  });

  it('joins overlapping hits into one blank', () => {
    const r = blankOutput(`${CANARY}${CANARY_MARKER}-${TOKEN} tail`, held);
    expect(r.text).toBe(`${BLANK} tail`);
  });

  it('never holds the matched text in what it returns, or anywhere but the text it was given', () => {
    const r = blankOutput(`a ${TOKEN} b ${CANARY} c ${CANARY_MARKER}z d`, held);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(JSON.stringify(r)).not.toContain(CANARY);
    expect(JSON.stringify(r)).not.toContain(CANARY_MARKER);
  });

  it('skips a held value shorter than the screen’s floor, as screen() does, but still blanks the marker', () => {
    expect(blankOutput('a short abc12 value', { known: ['abc12'] }).blanked).toBe(false);
    expect(blankOutput(`a ${CANARY_MARKER} value`, { known: ['abc12'] }).blanked).toBe(true);
  });

  it('holds back the whole text, and says so, when it cannot check it', () => {
    expect(blankOutput(undefined as unknown as string, held)).toEqual({ text: UNCHECKED_TEXT, blanked: true, unchecked: true });
    const broken = { get known(): string[] { throw new Error('boom'); } };
    expect(blankOutput('a clean message', broken)).toEqual({ text: UNCHECKED_TEXT, blanked: true, unchecked: true });
  });

  it('is linear: a long text with many hits and a long unbroken run is checked in a moment', () => {
    const started = cpuNow();
    const text = `${'x'.repeat(2_000_000)}${CANARY_MARKER}${'y'.repeat(2_000_000)}\n${`${CANARY} `.repeat(50_000)}`;
    const r = blankOutput(text, held);
    expect(r.blanked).toBe(true);
    expect(r.text).not.toContain(CANARY);
    expect(cpuNow() - started).toBeLessThan(5000);
  });

  it('finds what screen() finds: the same text, the same verdict, so the output door and the other doors agree', () => {
    for (const text of [`a ${TOKEN} b`, `a ${CANARY_MARKER} b`, `x ${Buffer.from(TOKEN).toString('base64')}`, 'nothing here at all']) {
      const screened = screen(text, { known: [TOKEN], canaries: [CANARY] }).refused;
      expect(blankOutput(text, held).blanked, text.slice(0, 12)).toBe(screened);
    }
  });
});

describe('blankOutput: a long hostile run costs one pass, not one pass per hit', () => {
  const held = { known: [TOKEN], canaries: [CANARY] };
  // Measured before the fix (this machine, Node 22): 176 KB of marker text took about 27 s, 176 KB of base64 about 19 s. After: well under a second.
  // The bound is generous (a loaded CI box) and still far below the old time, so the old behaviour fails it.
  const BOUND_MS = 8000;

  it('a run of back-to-back markers', () => {
    const text = CANARY_MARKER.repeat(Math.ceil(176_000 / CANARY_MARKER.length));
    const started = cpuNow();
    const r = blankOutput(text, held);
    const took = cpuNow() - started;
    expect(r.text).toBe(BLANK);
    expect(took).toBeLessThan(BOUND_MS);
  });

  it('a long base64 run of back-to-back markers', () => {
    const text = Buffer.from(CANARY_MARKER.repeat(Math.ceil(130_000 / CANARY_MARKER.length))).toString('base64');
    const started = cpuNow();
    const r = blankOutput(text, held);
    expect(r.blanked).toBe(true);
    expect(r.text).toBe(BLANK);
    expect(cpuNow() - started).toBeLessThan(BOUND_MS);
  });

  it('the same run, but every hit separated by a space (many spans)', () => {
    const text = `${CANARY_MARKER}z `.repeat(30_000);
    const started = cpuNow();
    const r = blankOutput(text, held);
    expect(r.text).toBe(`${BLANK} `.repeat(30_000));
    expect(cpuNow() - started).toBeLessThan(BOUND_MS);
  });

  it('a plain value repeated, and a value that overlaps itself', () => {
    const text = CANARY.repeat(50_000);
    const started = cpuNow();
    expect(blankOutput(text, held).text).toBe(BLANK.repeat(50_000));
    expect(cpuNow() - started).toBeLessThan(BOUND_MS);
  });
});

describe('base64 wrapped at a column is still found (the default of GNU base64 is 76, PEM is 64)', () => {
  const value = `ghp_${CANARY_MARKER}Qz7abcdefghijklmnopqrstuvwxyz0123456789`;
  const wrap = (s: string, width: number, eol: string) => s.replace(new RegExp(`(.{${width}})(?=.)`, 'g'), `$1${eol}`);
  const flat = (s: string) => s.replace(/\s/g, '');

  for (const width of [64, 76]) {
    for (const eol of ['\n', '\r\n']) {
      it(`width ${width}, ${JSON.stringify(eol)}: every alignment is refused by screen() and blanked whole by blankOutput`, () => {
        for (const form of ['base64', 'base64url'] as const) {
          for (let pad = 0; pad < 3 * width; pad++) {
            // The value sits after `pad` bytes, so the break falls at every offset inside it, at every base64 alignment.
            const enc = Buffer.from(`${'p'.repeat(pad)}${value} tail`).toString(form);
            const wrapped = wrap(enc, width, eol);
            if (pad >= 3 && !wrapped.includes(eol)) continue;
            const label = `${form} pad ${pad}`;
            expect(screen(wrapped, {}).refused, label).toBe(true);
            expect(screen({ a: [wrapped] }, {}).refused, label).toBe(true);
            const r = blankOutput(wrapped, {});
            expect(r.blanked, label).toBe(true);
            expect(flat(r.text), label).toBe(BLANK);
          }
        }
      });
    }
  }

  it('a held value and a canary wrapped at 76 are found too, with text around them', () => {
    for (const v of [TOKEN, CANARY]) {
      for (let pad = 0; pad < 80; pad++) {
        const wrapped = wrap(Buffer.from(`${'.'.repeat(pad)}${v}`).toString('base64'), 76, '\n');
        const opts = { known: [TOKEN], canaries: [CANARY] };
        expect(screen(`mail:\n${wrapped}\n. bye`, opts).refused, `${v.slice(0, 5)} ${pad}`).toBe(true);
        expect(blankOutput(`mail:\n${wrapped}\n. bye`, opts).text, `${v.slice(0, 5)} ${pad}`).toBe(`mail:\n${BLANK}\n. bye`);
      }
    }
  });

  it('a wrapped base64 marker blanks the base64 only: the words on the next line stay', () => {
    for (const form of ['base64', 'base64url'] as const) {
      for (let pad = 0; pad < 80; pad++) {
        const wrapped = wrap(Buffer.from(`${'.'.repeat(pad)}${value}`).toString(form), 76, '\n');
        const label = `${form} pad ${pad}`;
        // The next line opens with a character that is not base64, so it cannot be read as the blob's last wrapped line.
        expect(blankOutput(`mail:\n${wrapped}\n(see below) and more words`, {}).text, label).toBe(`mail:\n${BLANK}\n(see below) and more words`);
        expect(blankOutput(`mail:\n${wrapped}\n. bye`, {}).text, label).toBe(`mail:\n${BLANK}\n. bye`);
      }
    }
  });

  /** Every wrap a tool makes, at every offset, as [label, the encoded lines]. The canary is the last thing encoded, so only the break ends it. */
  const canaryText = `plain-0123456789abcdef-${CANARY_MARKER}-fedcba98765`;
  const blobs = [44, 60, 64, 76].flatMap((width) =>
    ['\n', '\r\n'].flatMap((eol) =>
      Array.from({ length: 60 }, (_, pad): [string, string, string] => [`width ${width} pad ${pad}`, wrap(Buffer.from(`${'.'.repeat(pad)} ${canaryText}`).toString('base64'), width, eol), eol]),
    ),
  );

  it('the words on the lines around a wrapped canary stay, though they are base64 characters too', () => {
    for (const [label, blob, eol] of blobs) {
      // One unwrapped line, or a last line that is full and unpadded, looks the same as one with more to come. A short word after it may
      // go too, so only the lines above it and the last one are checked there.
      const lines = blob.split(eol);
      const full = lines.length === 1 || (lines.at(-1)!.length === lines[0]!.length && !lines.at(-1)!.endsWith('='));
      for (const [above, below] of [['ok', 'thanks'], ['Hello', 'bye'], ['Summary', 'VERDICT: PASS'], ['All tests passed', 'done']]) {
        const r = blankOutput(`first line${eol}${above}${eol}${blob}${eol}${below}${eol}last line`, {});
        if (full) expect(r.text, `${label} ${above}`).toMatch(new RegExp(`^first line${eol}${above}${eol}\\[blanked\\][^]*${eol}last line$`));
        else expect(r.text, `${label} ${above}`).toBe(`first line${eol}${above}${eol}${BLANK}${eol}${below}${eol}last line`);
      }
    }
  });

  it('nothing of a wrapped canary is left: next to bytes that are not text, two in one blob, uneven lines, words after the last line', () => {
    // Any 6 characters in a row of the canary's own random text, decoded from what is left at any alignment.
    const parts = canaryText.split(CANARY_MARKER);
    const pieces = parts.flatMap((s) => Array.from({ length: s.length - 5 }, (_, i) => s.slice(i, i + 6)));
    const leaks = (left: string) =>
      left.split(BLANK).flatMap((p) => [p.replace(/[\r\n]/g, ''), ...p.split(/[\r\n]+/)]).flatMap((p) => p.match(/[A-Za-z0-9+/=]{8,}/g) ?? [])
        .some((run) => [0, 1, 2, 3].some((o) => { const d = Buffer.from(run.slice(o), 'base64').toString('latin1'); return pieces.some((x) => d.includes(x)); }));
    expect(leaks(wrap(Buffer.from(canaryText).toString('base64'), 44, '\n')), 'the check itself sees a leak').toBe(true);
    const b64 = (s: string) => Buffer.from(s, 'latin1').toString('base64');
    for (const width of [16, 44, 60, 64, 76]) {
      for (let pad = 0; pad < 60; pad++) {
        const lead = `${'.'.repeat(pad)} `;
        const texts = [...['\x1b', '\x00', '\xff'].map((c) => `${lead}${c}${canaryText}${c}tail`), `${lead}${canaryText} ${'.'.repeat(pad % 7)} ${canaryText} end`];
        for (const t of texts) expect(leaks(blankOutput(`mail:\n${wrap(b64(t), width, '\n')}\nbye`, {}).text), `width ${width} pad ${pad}`).toBe(false);
        for (const z of [').', '" }', ' ok']) expect(leaks(blankOutput(`mail:\n${wrap(b64(`${lead}${canaryText} end`), width, '\n')}${z}`, {}).text), `width ${width} pad ${pad} ${z}`).toBe(false);
      }
    }
    for (let pad = 0; pad < 300; pad++) {
      const s = b64(`${'.'.repeat(pad % 60)} ${canaryText} end`);
      let uneven = '';
      for (let i = 0, k = pad; i < s.length; ) {
        const n = 5 + (k = (k * 7 + 3) % 31);
        uneven += `${s.slice(i, i + n)}\n`;
        i += n;
      }
      expect(leaks(blankOutput(`mail:\n${uneven}bye`, {}).text), `uneven ${pad}`).toBe(false);
    }
  });

  it('the plain marker still blanks its whole run of non-space characters', () => {
    expect(blankOutput(`a ghp_${CANARY_MARKER}Qz7.tail-of-it b`, {}).text).toBe(`a ${BLANK} b`);
  });

  it('wrapped base64 inside invalid UTF-8 bytes is found by the byte screen', () => {
    const wrapped = wrap(Buffer.from(`..${value}`).toString('base64'), 76, '\n');
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00]), Buffer.from(wrapped), Buffer.from([0xff])]);
    expect(screen(bytes, {}).refused).toBe(true);
  });

  it('text with line breaks and no base64 of a value is left alone, and stays the same string', () => {
    const text = 'line one\r\nline two\n' + 'A'.repeat(76) + '\n' + 'B'.repeat(76);
    expect(blankOutput(text, { known: [TOKEN] })).toEqual({ text, blanked: false, unchecked: false });
    expect(screen(text, { known: [TOKEN] }).refused).toBe(false);
  });

  it('is linear on a long wrapped run', () => {
    const text = wrap(Buffer.from(`${'q'.repeat(400_000)}${value}`).toString('base64'), 76, '\n');
    const started = cpuNow();
    expect(blankOutput(text, {}).blanked).toBe(true);
    expect(screen(text, {}).refused).toBe(true);
    expect(cpuNow() - started).toBeLessThan(8000);
  });
});

describe('notes: refusals only, and several notes as one', () => {
  const canary = `x ${CANARY_MARKER} y`;
  const shape = 'sk-' + 'ant-api03-' + 'A'.repeat(40);

  it('refusalsOf keeps the refusing hits of a screen result and drops the shapes', () => {
    const r = refusalsOf(screen({ changes: { patch: Buffer.from(`${canary}\n${shape}`) } }, { fields: [...GATEWAY_RESULT_FIELDS] }));
    expect(r.refused).toBe(true);
    expect(r.flagged).toBe(false);
    expect(r.kinds).toEqual(['canary-marker']);
    expect(r.hits.every((h) => h.action === 'refuse')).toBe(true);
    expect(r.fields).toEqual(['changes.patch']);
    // Shape only: nothing is left.
    const clean = refusalsOf(screen({ changes: { patch: Buffer.from(shape) } }, { fields: [...GATEWAY_RESULT_FIELDS] }));
    expect(clean).toMatchObject({ refused: false, flagged: false, kinds: [], hits: [], fields: [] });
  });

  const flag = (kinds: ScreenNote['kinds'], fields: string[]): ScreenNote => ({ refused: false, flagged: true, kinds, fields });
  const refusal = (kinds: ScreenNote['kinds'], fields: string[]): ScreenNote => ({ refused: true, kinds, fields });

  it('mergeNotes: nothing in, nothing out; one note is itself; flags add up; a refusal stands alone', () => {
    expect(mergeNotes([])).toBeUndefined();
    expect(mergeNotes([undefined, undefined])).toBeUndefined();
    expect(mergeNotes([flag(['jwt'], ['result'])])).toEqual(flag(['jwt'], ['result']));
    expect(mergeNotes([flag(['random-string'], ['result']), flag(['jwt', 'random-string'], ['changes.added[]'])])).toEqual(flag(['jwt', 'random-string'], ['changes.added[]', 'result']));
    expect(mergeNotes([flag(['jwt'], ['result']), refusal(['canary-marker'], ['error']), refusal(['known-value'], ['result'])])).toEqual(refusal(['known-value', 'canary-marker'], ['error', 'result']));
  });

  it('mergeNotes: any unchecked refusal is the unchecked refusal', () => {
    expect(mergeNotes([refusal(['canary-marker'], ['result']), { refused: true, kinds: [], fields: [], unchecked: true }])).toEqual({ refused: true, kinds: [], fields: [], unchecked: true });
  });

  it('a gateway field survives parseScreenNote, and the worker door’s own list is not widened', () => {
    expect(parseScreenNote({ refused: true, kinds: ['canary-marker'], fields: ['changes.patch', 'changes.patch.*', 'made-up'] })?.fields).toEqual(['changes.patch', 'changes.patch.*']);
    expect(STAGE_RESULT_FIELDS).not.toContain('changes.patch');
  });
});
