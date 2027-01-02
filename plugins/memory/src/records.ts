/**
 * Memory records, their keys, screening and ranking (ADR 0016, points 1, 2 and 4). Everything here is a pure function of its
 * inputs, so it can be tested without a kernel. Every function that runs on a write or a recall is linear in its input and
 * cuts text to a fixed length first: a 1 MB task title or note costs no more than its first few thousand characters.
 */
import { createHash, randomUUID } from 'node:crypto';
import { findSecrets, type SecretKind } from '@bulig/secret-scan';
import { clipText, wellFormed } from '@bulig/text';

export const MEMORY_TYPES = ['preference', 'fact', 'decision', 'correction'] as const;
export type MemoryType = (typeof MEMORY_TYPES)[number];

/**
 * `lesson`: written by this plugin from facts on record at job end. `person`: added by a person through a channel. `review`: the AI
 * reviewer's words, kept because a person tapped Keep. It fades like a lesson: the words are a model's, only the tap is the person's.
 */
export type MemorySource = 'lesson' | 'person' | 'review';
const SOURCES: readonly unknown[] = ['lesson', 'person', 'review'];

/** A record as ADR 0016 point 1 gives it, plus `data` for a field a model chose (point 3), kept out of the sentence. */
export interface MemoryRecord {
  id: string;
  type: MemoryType;
  /** `global` or `repo:<alias>`. */
  scope: string;
  text: string;
  source: MemorySource;
  importance: number;
  confidence: number;
  createdAt: string;
  lastUsedAt: string;
  uses: number;
  wins: number;
  /** A value a model chose: the text of a command. At most MAX_DATA characters, never part of `text`. */
  data?: { command: string };
}

/** Importance by type (ADR 0016 point 4). */
export const IMPORTANCE: Readonly<Record<MemoryType, number>> = { correction: 1.0, decision: 0.8, preference: 0.7, fact: 0.5 };

/** Longest record text. A person's note longer than this is refused, not cut, so nobody's meaning is lost half way. */
export const MAX_TEXT = 500;
/** Longest model-chosen value kept in `data` (ADR 0016 point 3). Longer values are cut. */
export const MAX_DATA = 200;
/** Most characters of a task title (or any query) that are read for ranking. The rest is ignored. */
export const MAX_QUERY_CHARS = 1000;
/** Most distinct words kept from one text for ranking. */
export const MAX_TOKENS = 200;
/** Half-life of recency, in days, from `lastUsedAt` (ADR 0016 point 4; an open question in the ADR). */
export const HALF_LIFE_DAYS = 30;
/** Records scoring below this are not recalled. */
export const MIN_SCORE = 0.05;
export const START_CONFIDENCE = 0.5;
/** How much a recalled record's confidence moves when its job ends done (up) or failed (down). Kept within 0 and 1. */
export const CONFIDENCE_STEP = 0.1;
/** Most records kept in one scope. A write to a full scope is refused; upkeep (ADR 0016 point 8) is what makes room. */
export const MAX_PER_SCOPE = 500;

const DAY_MS = 86_400_000;
const CONTROL = /[\u0000-\u001f\u007f-\u009f؜​-‏‪-‮⁠⁦-⁩﻿]+/g;

/** One line of plain text: control and invisible characters become spaces, runs of space become one, ends trimmed, no lone surrogates. */
export function flatten(text: string): string {
  return wellFormed(text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim());
}

/** Common English words that carry no meaning for ranking. Short and fixed, so a person can read it. */
const STOP = new Set(
  'a an and are as at be been but by can do does for from had has have if in into is it its not of on or so than that the their then there these this those to was were will with you your'.split(' '),
);

/**
 * The distinct words of `text`, lower-cased, for word overlap. Only the first `maxChars` characters are read, at most MAX_TOKENS
 * words are kept, stop words and one-character words are dropped. A word is a run of letters and digits in any script. The split is a
 * single linear pass; nothing here can backtrack.
 */
export function tokenize(text: string, maxChars = MAX_QUERY_CHARS): Set<string> {
  const out = new Set<string>();
  for (const w of clipText(text, maxChars).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w.length < 2 || STOP.has(w)) continue;
    out.add(w);
    if (out.size >= MAX_TOKENS) break;
  }
  return out;
}

/** What a cut value ends with, so a reader knows it is not the whole command. */
export const CUT_MARK = ' [cut]';
/** The worker cuts a command it records at this many characters (worker-claude-code's MAX_TARGET). A target this long may be cut already. */
export const WORKER_TARGET_CAP = 300;

/**
 * `text` cut to at most `max` characters with no partial word left at the end, then marked with CUT_MARK. A word is a run of
 * non-space characters, so the last word goes whenever the cut may have fallen inside it: always when `arrivedCut` (the text came
 * already cut by someone else, who did not say where), and otherwise unless the character just past the cut is a space. So a
 * credential that crosses the cut is dropped whole, never kept as a fragment the screen no longer knows. Text that fits and did not
 * arrive cut comes back unchanged. Linear: one scan back from the cut.
 */
export function cutWhole(text: string, max: number, arrivedCut = false): string {
  if (text.length <= max && !arrivedCut) return text;
  const budget = Math.max(0, max - CUT_MARK.length);
  let t = clipText(text, budget);
  const atBoundary = !arrivedCut && t.length < text.length && /\s/.test(text.charAt(t.length));
  if (!atBoundary) {
    let i = t.length;
    while (i > 0 && !/\s/.test(t.charAt(i - 1))) i--;
    t = t.slice(0, i);
  }
  t = t.trimEnd();
  return t ? `${t}${CUT_MARK}` : '';
}

/** Longest repo path read. A longer one is not named (alias `unnamed`), so nothing cut from it reaches a key or a file. */
export const MAX_REPO_CHARS = 4096;

/** Credential kinds in a repo path or alias, screened whole before aliasOf cuts it to a name. Over MAX_REPO_CHARS it is not read. */
export const screenRepo = (repo: string): SecretKind[] => (repo.length > MAX_REPO_CHARS ? [] : findSecrets(repo));

/**
 * The short name of a repo. A name listed in `repos` (alias to path, as in the Telegram config) wins; otherwise the last part of
 * the path. Cut to 64 characters of letters, digits, `.`, `_` and `-`, so it is safe in a state key and a file name. A job's `repo`
 * is a path on the host, which never goes into a key or a file name whole. Callers that store the alias screen the whole path first
 * (screenRepo), so the cut to 64 characters can never hide a credential the screen would have seen.
 */
export function aliasOf(repo: string, repos: Readonly<Record<string, string>> = {}): string {
  if (repo.length > MAX_REPO_CHARS) return 'unnamed';
  const r = repo;
  const listed = Object.entries(repos).find(([alias, path]) => alias === r || path === r || expandHome(path) === r);
  const raw = listed ? listed[0] : (r.split(/[\\/]/).filter(Boolean).pop() ?? '');
  const safe = raw.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64);
  return safe || 'unnamed';
}

/** A leading `~/` replaced with the home folder, as the CLI does for config paths. */
export function expandHome(p: string): string {
  const home = process.env.HOME ?? '';
  return home && (p === '~' || p.startsWith('~/')) ? home + p.slice(1) : p;
}

export const repoScope = (alias: string): string => `repo:${alias}`;
/** The state key prefix for one scope. The trailing colon keeps `repo:a` from listing `repo:ab`. */
export const scopePrefix = (scope: string): string => `mem:${scope}:`;
export const recordKey = (scope: string, id: string): string => `${scopePrefix(scope)}${id}`;
const SCOPE = /^(global|repo:[A-Za-z0-9._-]{1,64})$/;
export const validScope = (s: unknown): s is string => typeof s === 'string' && SCOPE.test(s);

/** A lesson's id comes from what it says, so the same lesson from two jobs is one record. */
export function lessonId(scope: string, type: MemoryType, text: string, data?: { command: string }): string {
  return createHash('sha256').update(`${scope}\n${type}\n${text}\n${data?.command ?? ''}`).digest('hex').slice(0, 16);
}

/** A person's note gets a random id. */
export const personId = (): string => randomUUID().replace(/-/g, '').slice(0, 16);

/** A new record with the starting numbers. */
export function newRecord(input: { id: string; type: MemoryType; scope: string; text: string; source: MemorySource; data?: { command: string } }, now: Date): MemoryRecord {
  const at = now.toISOString();
  return {
    id: input.id,
    type: input.type,
    scope: input.scope,
    text: input.text,
    source: input.source,
    importance: IMPORTANCE[input.type],
    confidence: START_CONFIDENCE,
    createdAt: at,
    lastUsedAt: at,
    uses: 0,
    wins: 0,
    ...(input.data && { data: input.data }),
  };
}

const num01 = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 1;
const count = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const iso = (v: unknown): v is string => typeof v === 'string' && v.length <= 40 && Number.isFinite(Date.parse(v));

/** A record read back from state, checked field by field. Anything else gives undefined and is skipped, never trusted. */
export function parseRecord(v: unknown): MemoryRecord | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.id !== 'string' || !/^[0-9a-f]{1,32}$/.test(r.id)) return undefined;
  if (!(MEMORY_TYPES as readonly unknown[]).includes(r.type)) return undefined;
  if (!validScope(r.scope)) return undefined;
  if (typeof r.text !== 'string' || r.text.length === 0 || r.text.length > MAX_TEXT) return undefined;
  if (!SOURCES.includes(r.source)) return undefined;
  if (!num01(r.importance) || !num01(r.confidence) || !iso(r.createdAt) || !iso(r.lastUsedAt) || !count(r.uses) || !count(r.wins)) return undefined;
  let data: { command: string } | undefined;
  if (r.data !== undefined) {
    const c = (r.data as { command?: unknown } | null)?.command;
    if (typeof c !== 'string' || c.length > MAX_DATA) return undefined;
    data = { command: c };
  }
  return {
    id: r.id, type: r.type as MemoryType, scope: r.scope, text: r.text, source: r.source as MemorySource, importance: r.importance, confidence: r.confidence,
    createdAt: r.createdAt, lastUsedAt: r.lastUsedAt, uses: r.uses, wins: r.wins, ...(data && { data }),
  };
}

/**
 * The credential kinds found anywhere in a record's text fields: the sentence, the scope and the model-chosen data. The
 * caller refuses the whole record on any hit (ADR 0016 point 2). Inputs are already bounded (MAX_TEXT, MAX_DATA, 64-character
 * alias), and findSecrets is linear (its own timing test), so this is cheap on every write.
 */
export function screenRecord(rec: Pick<MemoryRecord, 'text' | 'scope' | 'data'>): SecretKind[] {
  const kinds = new Set<SecretKind>();
  for (const t of [rec.text, rec.scope, rec.data?.command ?? '']) for (const k of findSecrets(t)) kinds.add(k);
  return [...kinds];
}

/** What a recall is matched against: the words of the task title, and the repo alias. */
export interface Query {
  title: Set<string>;
  alias?: string;
}

export function queryOf(title: string, alias?: string): Query {
  return { title: tokenize(title), ...(alias !== undefined && { alias }) };
}

/** Share of relevance that comes from the repo, and from the task title. They add up to 1. */
export const REPO_WEIGHT = 0.4;
export const TITLE_WEIGHT = 0.6;

/**
 * Word overlap with the task title plus repo alias, from 0 to 1. REPO_WEIGHT comes from the repo: a record kept for this repo, or
 * one whose text names every word of the alias. TITLE_WEIGHT comes from the title: the share of the title's words found in the
 * record. So a lesson from the same repo can be recalled for a task whose title shares none of its words, a global note needs a
 * word in common, and a note that matches the task well can outrank a repo lesson that does not. The ADR names the inputs but not
 * the weights; these are the plugin's choice, to be checked against a month of real jobs like the half-life.
 */
export function relevance(rec: MemoryRecord, q: Query): number {
  const words = tokenize(rec.text, MAX_TEXT);
  let fromRepo = 0;
  if (q.alias !== undefined) {
    const aliasWords = tokenize(q.alias, 64);
    if (rec.scope === repoScope(q.alias) || (aliasWords.size > 0 && [...aliasWords].every((w) => words.has(w)))) fromRepo = REPO_WEIGHT;
  }
  let shared = 0;
  for (const w of q.title) if (words.has(w)) shared++;
  const fromTitle = q.title.size ? (TITLE_WEIGHT * shared) / q.title.size : 0;
  return fromRepo + fromTitle;
}

/** Recency: 1 when used just now, half after HALF_LIFE_DAYS from `lastUsedAt`. A person's record never fades (ADR 0016 point 4). */
export function recency(rec: MemoryRecord, now: number): number {
  if (rec.source === 'person') return 1;
  const days = Math.max(0, now - Date.parse(rec.lastUsedAt)) / DAY_MS;
  return Math.pow(0.5, days / HALF_LIFE_DAYS);
}

/** importance x confidence x recency: the score with relevance left out, used to sort the readable export. */
export const standing = (rec: MemoryRecord, now: number): number => rec.importance * rec.confidence * recency(rec, now);

/** relevance x importance x confidence x recency (ADR 0016 point 4). */
export const score = (rec: MemoryRecord, q: Query, now: number): number => relevance(rec, q) * standing(rec, now);

/** The records worth recalling for `q`, best first, at most `limit`. Records below MIN_SCORE are left out. Ties keep the newer first. */
export function rank(records: readonly MemoryRecord[], q: Query, now: number, limit: number): Array<{ record: MemoryRecord; score: number }> {
  return records
    .map((record) => ({ record, score: score(record, q, now) }))
    .filter((r) => r.score >= MIN_SCORE)
    .sort((a, b) => b.score - a.score || b.record.lastUsedAt.localeCompare(a.record.lastUsedAt) || a.record.id.localeCompare(b.record.id))
    .slice(0, limit);
}

/** A confidence moved by one step and kept within 0 and 1, rounded so repeated steps do not drift. */
export const stepConfidence = (c: number, up: boolean): number => Math.round(Math.min(1, Math.max(0, c + (up ? CONFIDENCE_STEP : -CONFIDENCE_STEP))) * 1000) / 1000;
