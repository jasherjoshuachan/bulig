/**
 * The note a door sends in place of what it refused, or next to what it flagged (ADR 0017 point 5): `screen: { refused, kinds,
 * fields }`. Kinds and places only, never the matched text, a key, a path or a patch. The worker builds one from its `screen()`
 * result (order of work step 4); the gateway carries it over the wire; `pipeline-dev` reads it back with `parseScreenNote`, which
 * keeps only what the worker door could have written, so a note cannot carry text of its own.
 */
import { HIDDEN_FIELD, ROOT_FIELD, SCREEN_KINDS, type ScreenKind, type ScreenResult } from './screen.ts';

/**
 * The fields the worker door names (ADR 0017 point 5, the first row of the table): every string field of `stage.completed` and
 * `stage.failed`, and the changes under `changes`. Passed to `screen()` as its `fields` allowlist, so a hit reads as a place.
 */
export const STAGE_RESULT_FIELDS = [
  'result',
  'error',
  'sessionId',
  'evidence[].tool',
  'evidence[].target',
  'evidence[].diffPaths[]',
  'evidence[].out',
  'changedPaths[]',
  'repoFacts.dirs[]',
  'repoFacts.deps[]',
  'changes.files[]',
  'changes.added[]',
  'changes.binary[]',
  'changes.commits[]',
] as const;

/**
 * The fields the github door names (ADR 0017 point 5, the github row; order of work step 5), by what is about to leave: the work about to
 * be committed (`commit.*`), and the branch, the pull request and the commits about to be pushed (`branch`, `pr.*`, `push.*`). Passed to
 * `screen()` as its `fields` allowlist, so a hit reads as a place.
 */
export const GITHUB_DOOR_FIELDS = [
  'branch',
  'commit.message',
  'commit.files[]',
  'commit.added[]',
  'commit.binary[]',
  'pr.title',
  'pr.body',
  'push.files[]',
  'push.added[]',
  'push.binary[]',
  'push.commits[]',
  'push.objects[]',
] as const;

/** The fields the gateway's door names: the worker's, and the whole patch a remote worker sent (read as bytes, for what refuses only). */
export const GATEWAY_RESULT_FIELDS = [...STAGE_RESULT_FIELDS, 'changes.patch'] as const;

/** The most field names one note keeps. Every name the worker door can write fits (each field, each with `.*`, `*` and the root). */
export const MAX_NOTE_FIELDS = 32;

export interface ScreenNote {
  /** True when an exact value, a canary or the marker was found, or the screen could not look: nothing the stage wrote was sent. */
  refused: boolean;
  /** Set when only shape rules fired: the output was sent, and a person sees this note on the next card. */
  flagged?: true;
  /** What was found, each once, in SCREEN_KINDS order. On a refusal, only the kinds that refused. */
  kinds: ScreenKind[];
  /** Where, each once, sorted. Field names from STAGE_RESULT_FIELDS or GITHUB_DOOR_FIELDS only (or those plus `.*`, or `*`, or the root). */
  fields: string[];
  /** Set when the screen could not look at all (it threw, or the changes could not be read). Always a refusal. */
  unchecked?: true;
  /**
   * The door that refused, when it is not the worker's: only the gateway sets it, on its own refusal, so the stored text names the right
   * door. The wire schema does not take it from a worker, so a worker cannot name a door. A flag never carries it.
   */
  by?: 'gateway';
}

/** The note for a screen that could not look. A door treats that as a refusal: it cannot say the output is clean. */
export const UNCHECKED_NOTE: Readonly<ScreenNote> = Object.freeze({ refused: true, kinds: [], fields: [], unchecked: true as const });

const REFUSING = new Set<ScreenKind>(['known-value', 'canary', 'canary-marker']);
const KIND_SET = new Set<string>(SCREEN_KINDS);
const KNOWN_FIELDS = [...GATEWAY_RESULT_FIELDS, ...GITHUB_DOOR_FIELDS];
const FIELD_SET = new Set<string>([ROOT_FIELD, HIDDEN_FIELD, ...KNOWN_FIELDS, ...KNOWN_FIELDS.map((f) => `${f}.*`)]);

const byKind = (a: ScreenKind, b: ScreenKind) => SCREEN_KINDS.indexOf(a) - SCREEN_KINDS.indexOf(b);
const unchecked = (): ScreenNote => ({ ...UNCHECKED_NOTE });

/**
 * The note for a `screen()` result: undefined when it found nothing, a refusal (its refusing kinds and their fields) when any exact
 * value, canary or the marker was found, else a flag (every shape kind and its fields). A value that is not a screen result (a
 * screen that went wrong) is the unchecked refusal.
 */
export function noteOf(r: ScreenResult): ScreenNote | undefined {
  const ok =
    typeof r === 'object' &&
    r !== null &&
    typeof r.refused === 'boolean' &&
    typeof r.flagged === 'boolean' &&
    Array.isArray(r.kinds) &&
    Array.isArray(r.fields) &&
    Array.isArray(r.hits);
  if (!ok) return unchecked();
  if (r.refused) {
    const kinds = r.kinds.filter((k) => REFUSING.has(k)).sort(byKind);
    const fields = [...new Set(r.hits.filter((h) => h && h.action === 'refuse').map((h) => h.field))].sort();
    return { refused: true, kinds, fields };
  }
  if (r.flagged) return { refused: false, flagged: true, kinds: [...r.kinds].sort(byKind), fields: [...r.fields].sort() };
  return undefined;
}

/**
 * `r` with its shape hits taken out: only what refused (a held value, a canary, the marker) is left. For text where the shape rules
 * would flag what is not a secret (a whole patch: long paths and binary runs), but an exact hit must still refuse.
 */
export function refusalsOf(r: ScreenResult): ScreenResult {
  const hits = r.hits.filter((h) => h.action === 'refuse');
  const kinds = r.kinds.filter((k) => REFUSING.has(k));
  return { ...r, flagged: false, kinds, hits, fields: [...new Set(hits.map((h) => h.field))].sort() };
}

/**
 * Several notes as one, for a door that screens its input in parts, or that adds its own to the note the worker sent. Any refusal
 * makes it a refusal (kinds and fields of the refusals only, and `unchecked` when any was); otherwise any flag makes it a flag
 * (every kind and field). Undefined when there is no note at all.
 */
export function mergeNotes(notes: readonly (ScreenNote | undefined)[]): ScreenNote | undefined {
  const all = notes.filter((n): n is ScreenNote => n !== undefined);
  if (all.length === 0) return undefined;
  const refusals = all.filter((n) => n.refused);
  const used = refusals.length ? refusals : all;
  const by = refusals.some((n) => n.by === 'gateway') ? ({ by: 'gateway' } as const) : {};
  const kinds = [...new Set(used.flatMap((n) => n.kinds))].sort(byKind);
  const fields = [...new Set(used.flatMap((n) => n.fields))].sort().slice(0, MAX_NOTE_FIELDS);
  if (refusals.length) return refusals.some((n) => n.unchecked) ? { ...unchecked(), ...by } : { refused: true, kinds, fields, ...by };
  return { refused: false, flagged: true, kinds, fields };
}

/**
 * A note as another plugin or a remote worker sent it, cleaned: `refused` must be a boolean, kinds are kept only when they are
 * screen kinds, and field names only when a door could have written them (the worker's or the github plugin's). A refusal stays a refusal whatever is dropped.
 * Undefined when it is not a note, or says neither refused nor flagged.
 */
export function parseScreenNote(v: unknown): ScreenNote | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  if (typeof o.refused !== 'boolean') return undefined;
  const kinds = [...new Set((Array.isArray(o.kinds) ? o.kinds : []).filter((k): k is ScreenKind => typeof k === 'string' && KIND_SET.has(k)))].sort(byKind);
  const fields = [...new Set((Array.isArray(o.fields) ? o.fields : []).filter((f): f is string => typeof f === 'string' && FIELD_SET.has(f)))].sort().slice(0, MAX_NOTE_FIELDS);
  if (o.refused) {
    const by = o.by === 'gateway' ? ({ by: 'gateway' } as const) : {};
    return o.unchecked === true ? { ...unchecked(), ...by } : { refused: true, kinds: kinds.filter((k) => REFUSING.has(k)), fields, ...by };
  }
  if (o.flagged === true) return { refused: false, flagged: true, kinds, fields };
  return undefined;
}

/** The kinds and places of a note as one line, from fixed words only. */
export function screenLine(note: ScreenNote): string {
  if (note.unchecked) return 'the screen could not check it';
  const kinds = note.kinds.length ? note.kinds.join(', ') : 'a hit';
  return note.fields.length ? `${kinds} in ${note.fields.join(', ')}` : kinds;
}

/** The `error` of a stage a screen refused. It names the door (the worker's, or the gateway's) and says what was found and where, never what. */
export function refusalError(note: ScreenNote): string {
  return `refused by the ${note.by === 'gateway' ? "gateway's" : "worker's"} screen: ${screenLine(note)}. Nothing the stage wrote was sent.`;
}
