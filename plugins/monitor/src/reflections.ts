/**
 * The monitor's reflections (ADR 0016, point 8): the stale-job sweep and the failure-loop detector. Pure functions here; index.ts
 * runs them once a day on its own timer (daily.ts) and keeps their state. Both report and never act: nothing is cancelled or paused.
 *
 * A task title is text a person or a model wrote, so no title, and nothing cut from one, goes into a report or into state. A report
 * carries job ids, a repo alias and counts. Everything that reads a title cuts it to MAX_TITLE_CHARS first and is one linear pass.
 */
import { createHash } from 'node:crypto';
import { findSecrets } from '@bulig/secret-scan';

const HOUR_MS = 3_600_000;
/** A job `running` or `awaiting_approval` with no event for this long is stale. */
export const STALE_AFTER_MS = 24 * HOUR_MS;
/** Failed jobs in a row, on one repo, that make a loop. */
export const LOOP_RUN = 3;
/** Most repos whose run of failed jobs is kept. A new repo past this drops the one that failed longest ago. */
export const MAX_LOOP_REPOS = 200;
/** Most characters of a task title read for its words. The rest is ignored. */
export const MAX_TITLE_CHARS = 1000;
/** Most distinct words kept from one title. */
export const MAX_TITLE_WORDS = 200;
/** Most stale jobs listed in one report. `count` covers the rest. */
export const MAX_STALE_LISTED = 20;
/** Most job ids a summary sentence names. */
const MAX_NAMED = 5;
const MAX_REPO_CHARS = 4096;
const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;
const ALIAS = /^[A-Za-z0-9._-]{1,64}$/;

/** Common English words that say nothing about what a task is. The same list the memory plugin ranks with. */
const STOP = new Set(
  'a an and are as at be been but by can do does for from had has have if in into is it its not of on or so than that the their then there these this those to was were will with you your'.split(' '),
);

/**
 * The distinct words of a task title: lower-cased, split on anything that is not a letter or digit (any script), stop words dropped.
 * Only the first MAX_TITLE_CHARS characters are read and at most MAX_TITLE_WORDS words kept, so a 1 MB title costs no more than a
 * short one. The split is one linear pass with nothing that can backtrack.
 */
export function titleWords(title: string): Set<string> {
  const out = new Set<string>();
  for (const w of title.slice(0, MAX_TITLE_CHARS).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
    if (w === '' || STOP.has(w)) continue;
    out.add(w);
    if (out.size >= MAX_TITLE_WORDS) break;
  }
  return out;
}

/**
 * True when the words found in every title make up at least half the words of each title (exactly half counts). A title with no
 * words left after the stop words are dropped matches nothing, so it never makes a loop.
 */
export function shareHalf(titles: ReadonlyArray<Set<string>>): boolean {
  if (titles.length === 0 || titles.some((t) => t.size === 0)) return false;
  const [first, ...rest] = titles as [Set<string>, ...Set<string>[]];
  let common = 0;
  for (const w of first) if (rest.every((t) => t.has(w))) common++;
  return titles.every((t) => 2 * common >= t.size);
}

/** Whether the task titles of a run of failed jobs look like the same task tried again. */
export const looksLikeOneTask = (titles: readonly string[]): boolean => titles.length >= LOOP_RUN && shareHalf(titles.map(titleWords));

/** A repo's run of failed jobs. Ids only: the titles are read from the job store when the run is judged, and never kept. */
export interface LoopRun {
  /** Short name of the repo, for the report. */
  alias: string;
  /** The last failed jobs in a row, oldest first, at most LOOP_RUN. */
  failed: string[];
  /** Failed jobs in a row so far, which can be more than LOOP_RUN. */
  streak: number;
  /** When the last of them failed (ms), to drop the oldest repo when MAX_LOOP_REPOS is reached. */
  at: number;
  /** The newest failed job when this run was last reported, so one run is reported once. */
  reported?: string;
}

/**
 * The run after a job on this repo ended: a success resets it (undefined, nothing kept), a failure adds the job. The same job
 * twice (a repeated event) counts once. A cancelled job is neither, and the caller does not pass it.
 */
export function nextRun(prev: LoopRun | undefined, jobId: string, ok: boolean, alias: string, at: number): LoopRun | undefined {
  if (ok) return undefined;
  if (prev?.failed.includes(jobId)) return prev;
  return {
    alias,
    failed: [...(prev?.failed ?? []), jobId].slice(-LOOP_RUN),
    streak: (prev?.streak ?? 0) + 1,
    at,
    ...(prev?.reported !== undefined && { reported: prev.reported }),
  };
}

/** A run read back from state, checked field by field, or undefined. */
export function parseRun(v: unknown): LoopRun | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const r = v as Record<string, unknown>;
  if (typeof r.alias !== 'string' || !ALIAS.test(r.alias) || findSecrets(r.alias).length) return undefined;
  if (!Array.isArray(r.failed) || r.failed.length === 0 || r.failed.length > LOOP_RUN || r.failed.some((id) => typeof id !== 'string' || !JOB_ID.test(id))) return undefined;
  if (typeof r.streak !== 'number' || !Number.isInteger(r.streak) || r.streak < r.failed.length) return undefined;
  if (typeof r.at !== 'number' || !Number.isFinite(r.at)) return undefined;
  if (r.reported !== undefined && (typeof r.reported !== 'string' || !JOB_ID.test(r.reported))) return undefined;
  return { alias: r.alias, failed: r.failed as string[], streak: r.streak, at: r.at, ...(r.reported !== undefined && { reported: r.reported as string }) };
}

/** A key for a repo in state: a hash of its path, so the path is not stored and two folders with one name stay apart. */
export const repoKey = (repo: string): string => createHash('sha256').update(repo).digest('base64url').slice(0, 16);

/**
 * The short name of a repo for a report: the last part of its path, cut to 64 letters, digits, `.`, `_` and `-`. The whole path is
 * screened for credentials before it is cut, and the name after; a hit gives `withheld`. A path too long to read gives `unnamed`.
 */
export function repoAlias(repo: string): string {
  if (repo.length > MAX_REPO_CHARS) return 'unnamed';
  if (findSecrets(repo).length) return 'withheld';
  const last = repo.split(/[\\/]/).filter(Boolean).pop() ?? '';
  const safe = last.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 64);
  if (!safe) return 'unnamed';
  return findSecrets(safe).length ? 'withheld' : safe;
}

/**
 * When a job was last heard from, for the stale sweep: the later of the last event the monitor saw for it (`heard`, kept across a
 * restart) and the job's own `updatedAt` from the store (which a missed status change still moved). With neither, `at`: the time the
 * monitor first saw the job.
 */
export function lastHeard(seen: { at: number; heard?: number } | undefined, updatedAt: string, fallback: number): number {
  const fromStore = Date.parse(updatedAt);
  const known = [seen?.heard, Number.isFinite(fromStore) ? fromStore : undefined].filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return known.length ? Math.max(...known) : (seen?.at ?? fallback);
}

export interface StaleJob {
  id: string;
  status: 'running' | 'awaiting_approval';
  /** Whole hours since the job was last heard from. */
  quietHours: number;
}

export const quietHours = (ms: number): number => Math.floor(ms / HOUR_MS);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const named = (ids: readonly string[]) => ids.map((id) => id.slice(0, 8));

/** The fixed sentence for a stale-job report. Numbers, the first 8 characters of job ids and status words only. */
export function staleSummary(stale: readonly StaleJob[]): string {
  const list = stale.slice(0, MAX_NAMED).map((j) => `${j.id.slice(0, 8)} (${j.status === 'running' ? 'running' : 'awaiting approval'}, ${j.quietHours} h)`);
  const more = stale.length > MAX_NAMED ? ` and ${stale.length - MAX_NAMED} more` : '';
  return `${plural(stale.length, 'job')} with no event for 24 hours or more: ${list.join(', ')}${more}. Listed only: nothing was cancelled.`;
}

/** The fixed sentence for a failure-loop report. The repo alias, counts and the first 8 characters of job ids only. */
export function loopSummary(run: LoopRun): string {
  return `${plural(run.streak, 'failed job')} in a row on repo ${run.alias}, the last ${run.failed.length} with similar task titles: ${named(run.failed).join(', ')}. Reported only: nothing was paused.`;
}
