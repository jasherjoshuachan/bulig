/**
 * Lessons at job end (ADR 0016 point 3). Each lesson is a fixed template sentence filled from structured fields on the record:
 * stage names, statuses, attempts, counts. Text a model wrote (a review, a plan, a gate's warning lines, a command's output) is
 * never read into a sentence. The one model-chosen value kept, a check command's text, goes into `data`, cut at MAX_DATA.
 */
import type { Stage } from '@bulig/plugin-sdk';
import { clipText } from '@bulig/text';
import { MAX_DATA, flatten, type MemoryType } from './records.ts';

export interface Lesson {
  type: MemoryType;
  text: string;
  data?: { command: string };
}

/** One check command seen in a job: the stage where it first failed, and the stage where the same command later passed. */
export interface RunNote {
  command: string;
  failedIn: string;
  passedIn?: string;
}

/** What the plugin keeps about a running job until it ends, in its own state. */
export interface JobTrack {
  runs: RunNote[];
}

/** Most check commands tracked per job, and most evidence records read from one stage event (the worker's own cap). */
export const MAX_TRACKED_RUNS = 50;
export const MAX_RECORDS_READ = 300;
/** Most lessons of each kind written for one job, and most in all. */
export const MAX_CHECK_LESSONS = 3;
export const MAX_LESSONS = 10;

/**
 * A command that runs a check: tests, lint, type checks, a build or a verify script. Matched on whole words in the command, which
 * the worker already cut to 300 characters; one alternation with no nesting, so it cannot backtrack.
 */
const CHECK = /\b(?:test|tests|vitest|jest|pytest|mocha|playwright|lint|eslint|ruff|mypy|tsc|typecheck|verify|check|build)\b/i;
export const isCheckCommand = (command: string): boolean => CHECK.test(clipText(command, 300));

const STAGE = /^[a-z][a-z0-9-]{0,30}$/;
/** A stage name fit for a sentence, or undefined. Stage names come from the pipeline, but they arrive in a payload, so they are checked. */
const stageName = (v: unknown): string | undefined => (typeof v === 'string' && STAGE.test(v) ? v : undefined);

/**
 * Note the check commands in one stage's evidence. A command that fails is remembered with its stage; the same command passing
 * later (in that stage or a later one) marks it recovered. Only `run` records with a boolean `ok` and a string target count.
 * Returns the same track, changed.
 */
export function noteRuns(track: JobTrack, stage: unknown, evidence: unknown): JobTrack {
  const name = stageName(stage);
  if (!name || !Array.isArray(evidence)) return track;
  for (const r of evidence.slice(0, MAX_RECORDS_READ) as Array<Record<string, unknown> | null>) {
    if (typeof r !== 'object' || r === null || r.kind !== 'run' || typeof r.target !== 'string' || typeof r.ok !== 'boolean') continue;
    const command = clipText(flatten(clipText(r.target, 1000)), MAX_DATA);
    if (!command || !isCheckCommand(command)) continue;
    const seen = track.runs.find((n) => n.command === command);
    if (!r.ok && !seen && track.runs.length < MAX_TRACKED_RUNS) track.runs.push({ command, failedIn: name });
    else if (r.ok && seen && seen.passedIn === undefined) seen.passedIn = name;
  }
  return track;
}

/** A track read back from state, checked. Anything else starts empty. */
export function parseTrack(v: unknown): JobTrack {
  const runs = (v as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) return { runs: [] };
  const ok = runs.slice(0, MAX_TRACKED_RUNS).filter(
    (n): n is RunNote =>
      typeof n === 'object' && n !== null && typeof n.command === 'string' && n.command.length <= MAX_DATA && stageName(n.failedIn) !== undefined &&
      (n.passedIn === undefined || stageName(n.passedIn) !== undefined),
  );
  return { runs: ok };
}

const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);
const list = (xs: number[]): string => (xs.length <= 1 ? String(xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const outputOf = (s: Stage): Record<string, unknown> => (typeof s.output === 'object' && s.output !== null && !Array.isArray(s.output) ? (s.output as Record<string, unknown>) : {});
const nonEmptyList = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** Stages that review the work and send it back to build on a fail. */
const REVIEWERS = ['test', 'review'];

/**
 * The lessons one finished job proves, from its stages (oldest first, as the job API returns them) and its tracked runs. Five
 * kinds, as ADR 0016 point 3 lists them; each sentence is a template over names and counts.
 */
export function lessonsFor(stages: readonly Stage[], track: JobTrack): Lesson[] {
  const out: Lesson[] = [];

  // 1. A check command that failed and later passed (fact). The command is data, not part of the sentence.
  for (const n of track.runs.filter((r) => r.passedIn !== undefined).slice(0, MAX_CHECK_LESSONS)) {
    const text = n.failedIn === n.passedIn
      ? `A check command failed and later passed in the ${n.failedIn} stage of the same job.`
      : `A check command failed in the ${n.failedIn} stage and later passed in the ${n.passedIn} stage of the same job.`;
    out.push({ type: 'fact', text, data: { command: n.command } });
  }

  // 2. A review stage that sent the job back to build, by stage and attempt (fact). The reviewer's words are not read.
  for (const name of REVIEWERS) {
    const attempts = stages
      .map((s, i) => ({ s, i }))
      .filter(({ s, i }) => s.name === name && s.status === 'failed' && stages.slice(i + 1).some((later) => later.name === 'build'))
      .map(({ s }) => s.attempt)
      .filter((a) => Number.isInteger(a) && a > 0);
    if (attempts.length) {
      out.push({ type: 'fact', text: `The ${name} stage sent the job back to build ${times(attempts.length)} (${name} attempt${attempts.length > 1 ? 's' : ''} ${list(attempts)}).` });
    }
  }

  // 3. A person's deny of a named stage (correction). approval.denied carries no reason, so the lesson names the stage only.
  const denied = new Set(stages.filter((s) => /^approve-[a-z]{1,20}$/.test(s.name) && s.status === 'failed' && typeof outputOf(s).deniedBy === 'string').map((s) => s.name));
  for (const name of denied) out.push({ type: 'correction', text: `A person denied the ${name} stage.` });

  // 4. A revert offered by Eyes (fact): an approve-revert stage was opened. Names the Eyes stage that failed before it, if any.
  const offer = stages.findIndex((s) => s.name === 'approve-revert');
  if (offer >= 0) {
    const broke = stages.slice(0, offer).reverse().find((s) => (s.name === 'live' || s.name === 'deploy') && s.status === 'failed');
    out.push({ type: 'fact', text: broke ? `Eyes offered a revert after the ${broke.name} stage failed.` : 'Eyes offered a revert after the change was merged.' });
  }

  // 5. A gate warning that repeated (fact): the gate, the stage and the count. The warning lines quote the model, so they are not read.
  const warned = new Map<string, number>();
  for (const s of stages) {
    const name = stageName(s.name);
    if (!name) continue;
    const o = outputOf(s);
    if (nonEmptyList(o.unverified)) warned.set(`gate-evidence|${name}`, (warned.get(`gate-evidence|${name}`) ?? 0) + 1);
    if (nonEmptyList(o.promises)) warned.set(`gate-promise|${name}`, (warned.get(`gate-promise|${name}`) ?? 0) + 1);
  }
  for (const [key, n] of warned) {
    if (n < 2) continue;
    const [gate, name] = key.split('|');
    out.push({ type: 'fact', text: `${gate} warned on the ${name} stage ${times(n)} in one job.` });
  }

  return out.slice(0, MAX_LESSONS);
}
