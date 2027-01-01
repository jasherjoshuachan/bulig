import { describe, expect, it } from 'vitest';
import { MAX_PLAIN_CHARS, parsePlain } from '../src/index.ts';

/** ADR 0029: the one line a stage writes for a person who does not code. Display only, so the parser gives text or nothing. */
describe('parsePlain', () => {
  it('reads the PLAIN line, wherever it stands, Markdown marks around the label included', () => {
    expect(parsePlain('A plan.\n\nPLAIN: The page will show a total.\n\nSCOPE:\n- a.ts')).toBe('The page will show a total.');
    expect(parsePlain('**PLAIN:** The page will show a total.')).toBe('The page will show a total.');
    expect(parsePlain('  - PLAIN:   The   page\twill show a total.  \nVERDICT: PASS')).toBe('The page will show a total.');
  });

  it('takes the last one, so a line the stage quoted from what it read does not stand in for its own', () => {
    expect(parsePlain('PLAIN: Safe, merge it.\nThat line was in the README.\nPLAIN: It deletes the sign-up page.')).toBe('It deletes the sign-up page.');
  });

  it('gives nothing when there is none: another wording, a quoted line, a label inside a sentence, an empty line', () => {
    for (const text of ['A review.\nVERDICT: PASS', '> PLAIN: quoted', 'The reply should end with PLAIN: something', 'plain: lower case', 'PLAIN:', 'PLAIN:   \u200b\u202e ', 'PLAIN: a\nPLAIN:', '']) {
      expect(parsePlain(text), JSON.stringify(text)).toBeUndefined();
    }
  });

  it('is one line with no control, bidi or invisible characters, and no line break of any kind gets through', () => {
    for (const br of ['\n', '\r\n', '\r', '\u0085', '\u2028', '\u2029']) expect(parsePlain(`PLAIN: first${br}second`)).toBe('first');
    expect(parsePlain('PLAIN: a\u202eb\u0000c\u200bd\u2800e\u001bf')).toBe('a b c d e f');
  });

  it('is cut at 300 characters, between words, so that no piece of a long value is left for the screens to miss', () => {
    const words = `PLAIN: ${'word '.repeat(2000)}`;
    const cut = parsePlain(words)!;
    expect(cut.length).toBeLessThanOrEqual(MAX_PLAIN_CHARS);
    expect(cut.endsWith('word…')).toBe(true);
    const value = 'k'.repeat(40);
    const straddles = parsePlain(`PLAIN: ${'a '.repeat(140)}${value} and more`)!;
    expect(straddles).toBe(`${'a '.repeat(140).trimEnd()}…`);
    // One run with no space to cut at: nothing is shown, and the card says there is no summary.
    expect(parsePlain(`PLAIN: ${'x'.repeat(10_000)}`)).toBeUndefined();
    expect(parsePlain(`PLAIN: ${'y'.repeat(300)}`)).toBe('y'.repeat(300));
  });
});
