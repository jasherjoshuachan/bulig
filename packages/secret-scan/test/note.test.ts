import { describe, expect, it } from 'vitest';
import {
  GITHUB_DOOR_FIELDS,
  HIDDEN_FIELD,
  MAX_NOTE_FIELDS,
  ROOT_FIELD,
  STAGE_RESULT_FIELDS,
  UNCHECKED_NOTE,
  mergeNotes,
  noteOf,
  parseScreenNote,
  refusalError,
  screen,
  screenLine,
  type ScreenResult,
} from '../src/index.ts';

/**
 * The note a door sends in place of what it refused, or next to what it flagged (ADR 0017 point 5, order of work step 4): kinds and
 * places, never text. Fake values are built at run time, so no whole token sits in this file.
 */
const j = (...parts: string[]) => parts.join('');
const MARKER = j('BULIG', 'CANARY');
const fake = (tag: string) => j('fake', tag, 'qwertyuiopasdfgh');
/** Mixes upper case, lower case and digits over 20 characters: the `random-string` shape rule fires on it. */
const shaped = () => j('Qz7', 'aB3cD4eF5gH6iJ7kL8mN9');

const result = (over: Partial<ScreenResult>): ScreenResult => ({ refused: false, flagged: false, kinds: [], fields: [], hits: [], truncated: false, skipped: 0, ...over });

describe('noteOf: a screen result as a note', () => {
  it('a clean result has no note', () => {
    expect(noteOf(screen({ result: 'all good' }, { fields: [...STAGE_RESULT_FIELDS] }))).toBeUndefined();
  });

  it('a refusal names only the refusing kinds and their places, in the shape the ADR gives: { refused, kinds, fields }', () => {
    const known = fake('login');
    const r = screen({ result: `here it is ${known}`, evidence: [{ target: shaped() }] }, { known: [known], fields: [...STAGE_RESULT_FIELDS] });
    expect(r.refused).toBe(true);
    expect(r.flagged).toBe(true);
    const note = noteOf(r)!;
    expect(note).toEqual({ refused: true, kinds: ['known-value'], fields: ['result'] });
    expect(JSON.stringify(note)).not.toContain(known);
  });

  it('a shape-only result is a flag: { refused: false, flagged: true, kinds, fields }', () => {
    const note = noteOf(screen({ evidence: [{ target: shaped() }] }, { fields: [...STAGE_RESULT_FIELDS] }))!;
    expect(note).toEqual({ refused: false, flagged: true, kinds: ['random-string'], fields: ['evidence[].target'] });
  });

  it('a result that is not a screen result is a refusal that says the screen could not look', () => {
    for (const bad of [undefined, null, 'refused', {}, { refused: 'yes' }, { refused: false, flagged: false, kinds: 'x', fields: [], hits: [] }]) {
      expect(noteOf(bad as unknown as ScreenResult)).toEqual(UNCHECKED_NOTE);
    }
  });

  it('a refusing hit dropped past MAX_HITS still refuses: kinds come from the counted kinds, not only the kept hits', () => {
    const note = noteOf(result({ refused: true, kinds: ['canary', 'random-string'], hits: [], fields: [], truncated: true }))!;
    expect(note.refused).toBe(true);
    expect(note.kinds).toEqual(['canary']);
  });
});

describe('parseScreenNote: a note that came over the wire or from another plugin', () => {
  it('keeps a well-formed refusal and flag as they are', () => {
    expect(parseScreenNote({ refused: true, kinds: ['canary', 'known-value'], fields: ['result', 'changes.added[]'] })).toEqual({ refused: true, kinds: ['known-value', 'canary'], fields: ['changes.added[]', 'result'] });
    expect(parseScreenNote({ refused: false, flagged: true, kinds: ['jwt'], fields: ['evidence[].out'] })).toEqual({ refused: false, flagged: true, kinds: ['jwt'], fields: ['evidence[].out'] });
    expect(parseScreenNote({ refused: true, kinds: [], fields: [], unchecked: true })).toEqual(UNCHECKED_NOTE);
  });

  it('a field name is kept only when the worker door could have written it: an allowlisted path, that path plus .*, * or (root)', () => {
    const note = parseScreenNote({
      refused: true,
      kinds: ['canary'],
      fields: ['result', 'result.*', HIDDEN_FIELD, ROOT_FIELD, 'evidence[].target', fake('x'), MARKER, 'result.extra', '', 42, null],
    })!;
    expect(note.fields).toEqual([ROOT_FIELD, HIDDEN_FIELD, 'evidence[].target', 'result', 'result.*']);
  });

  it('the github door\'s field names are kept too, and every one of them with .* fits a note', () => {
    const names = [...GITHUB_DOOR_FIELDS, ...GITHUB_DOOR_FIELDS.map((f) => `${f}.*`)];
    const note = parseScreenNote({ refused: true, kinds: ['canary'], fields: [...names, HIDDEN_FIELD, ROOT_FIELD, 'commit.extra'] })!;
    expect(note.fields).toEqual([...names, HIDDEN_FIELD, ROOT_FIELD].sort());
    expect(note.fields.length).toBeLessThanOrEqual(MAX_NOTE_FIELDS);
  });

  it('a hit at the github door is named by its place', () => {
    const r = screen({ commit: { message: shaped() }, pr: { title: 'ok' }, push: { added: [shaped()] } }, { fields: [...GITHUB_DOOR_FIELDS] });
    expect(noteOf(r)).toEqual({ refused: false, flagged: true, kinds: ['random-string'], fields: ['commit.message', 'push.added[]'] });
  });

  it('drops unknown kinds, and caps the fields', () => {
    const many = [...STAGE_RESULT_FIELDS, ...STAGE_RESULT_FIELDS.map((f) => `${f}.*`), HIDDEN_FIELD, ROOT_FIELD];
    const note = parseScreenNote({ refused: true, kinds: ['canary', 'not-a-kind', fake('k')], fields: many })!;
    expect(note.kinds).toEqual(['canary']);
    expect(note.fields.length).toBeLessThanOrEqual(MAX_NOTE_FIELDS);
  });

  it('anything that is not a note is no note: refused must be a boolean', () => {
    for (const bad of [undefined, null, 'x', [], { kinds: [] }, { refused: 'true', kinds: [], fields: [] }, { refused: 1, kinds: [], fields: [] }]) expect(parseScreenNote(bad)).toBeUndefined();
  });

  it('a note that is neither refused nor flagged says nothing', () => {
    expect(parseScreenNote({ refused: false, kinds: ['jwt'], fields: ['result'] })).toBeUndefined();
  });

  it('a refusal stays a refusal even when everything in it is dropped: refused is what counts', () => {
    expect(parseScreenNote({ refused: true, kinds: [fake('k')], fields: [MARKER] })).toEqual({ refused: true, kinds: [], fields: [] });
  });
});

describe('the words: fixed text, kinds and places only', () => {
  it('screenLine names the kinds and the places', () => {
    expect(screenLine({ refused: true, kinds: ['known-value', 'canary'], fields: ['result', 'changes.binary[]'] })).toBe('known-value, canary in result, changes.binary[]');
    expect(screenLine({ refused: false, flagged: true, kinds: ['jwt'], fields: [] })).toBe('jwt');
    expect(screenLine(UNCHECKED_NOTE)).toBe('the screen could not check it');
  });

  it('refusalError says nothing the stage wrote was sent, and carries only the note', () => {
    expect(refusalError({ refused: true, kinds: ['canary'], fields: ['result'] })).toBe("refused by the worker's screen: canary in result. Nothing the stage wrote was sent.");
    expect(refusalError(UNCHECKED_NOTE)).toBe("refused by the worker's screen: the screen could not check it. Nothing the stage wrote was sent.");
  });
});

describe('refusalError names the door that refused', () => {
  it('the worker’s screen by default, the gateway’s when the gateway set it, and a flag never carries it', () => {
    const base = { refused: true as const, kinds: ['canary-marker' as const], fields: ['error'] };
    expect(refusalError(base)).toBe("refused by the worker's screen: canary-marker in error. Nothing the stage wrote was sent.");
    expect(refusalError({ ...base, by: 'gateway' })).toBe("refused by the gateway's screen: canary-marker in error. Nothing the stage wrote was sent.");
    expect(refusalError({ refused: true, kinds: [], fields: [], unchecked: true, by: 'gateway' })).toMatch(/^refused by the gateway's screen: the screen could not check it/);
  });

  it('parseScreenNote keeps only the one fixed word, and mergeNotes carries it on a refusal', () => {
    const base = { refused: true as const, kinds: ['canary-marker' as const], fields: ['error'] };
    expect(parseScreenNote({ ...base, by: 'gateway' })).toEqual({ ...base, by: 'gateway' });
    expect(parseScreenNote({ ...base, by: 'anything the sender likes' })).toEqual(base);
    expect(parseScreenNote({ refused: false, flagged: true, kinds: ['jwt'], fields: ['result'], by: 'gateway' })).not.toHaveProperty('by');
    expect(mergeNotes([{ refused: true, kinds: ['known-value'], fields: ['result'] }, { ...base, by: 'gateway' }])).toMatchObject({ by: 'gateway' });
    expect(mergeNotes([{ refused: true, kinds: ['known-value'], fields: ['result'] }])).not.toHaveProperty('by');
  });
});
