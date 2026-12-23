import { describe, expect, it } from 'vitest';
import { BLANK, CANARY_MARKER, UNCHECKED_TEXT, GATEWAY_RESULT_FIELDS, STAGE_RESULT_FIELDS, blankOutput, mergeNotes, parseScreenNote, refusalsOf, screen, type ScreenNote } from '../src/index.ts';

// Built from pieces and at run time, so no value in this file is a secret and none trips a screen run over this repo.
const TOKEN = ['bot', '4815162342', ['AAH', 'f1rstSecr3tValueXyz', 'Q9'].join('')].join(':');
const CANARY = ['plain', 'canary', 'value', '4f2a9c'].join('-');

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
    const started = Date.now();
    const text = `${'x'.repeat(2_000_000)}${CANARY_MARKER}${'y'.repeat(2_000_000)}\n${`${CANARY} `.repeat(50_000)}`;
    const r = blankOutput(text, held);
    expect(r.blanked).toBe(true);
    expect(r.text).not.toContain(CANARY);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('finds what screen() finds: the same text, the same verdict, so the output door and the other doors agree', () => {
    for (const text of [`a ${TOKEN} b`, `a ${CANARY_MARKER} b`, `x ${Buffer.from(TOKEN).toString('base64')}`, 'nothing here at all']) {
      const screened = screen(text, { known: [TOKEN], canaries: [CANARY] }).refused;
      expect(blankOutput(text, held).blanked, text.slice(0, 12)).toBe(screened);
    }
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
