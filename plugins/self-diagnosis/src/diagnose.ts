import type { Job, Stage } from '@bulig/plugin-sdk';
import { DRAFT_PREFIX, isDraftTitle } from '@bulig/text';

/**
 * What keeps going wrong, read from the record with no model (ADR 0019). A failed job is reduced to one signature, `<stage>:<kind>`, from
 * a closed list of kinds. Nothing else about the job leaves this file: no title, repository, error text or model text, because the job
 * made from it writes to a pull request that may be public.
 */

export const DAY_MS = 86_400_000;
const SYNTHETIC = /^\s*\[synthetic\]/i;
const STAGE = /^[a-z][a-z0-9-]{0,30}$/;

/** Each kind, and what it means in a sentence that starts with "it". */
export const KINDS = {
  rejected: 'ended with a FAIL verdict after every build attempt was used',
  'out-of-scope': 'left files outside the approved scope',
  'no-scope': 'gave a plan with no usable SCOPE block',
  conflict: 'hit a merge conflict with the base branch',
  checks: "stopped on the pull request's checks",
  timeout: 'ran out of time',
  'missing-tool': 'could not start a program it needs',
  error: 'stopped with an error',
} as const;
export type Kind = keyof typeof KINDS;

export interface Signature {
  stage: string;
  kind: Kind;
}
export const nameOf = (s: Signature): string => `${s.stage}:${s.kind}`;

const text = (v: unknown): string => (typeof v === 'string' ? v.slice(0, 2000) : '');

/** Endings that say nothing about Bulig. Matched anywhere in the text: a commit's error, for one, has "commit failed: " in front. */
const NOT_A_FAULT = [
  // A screen that stopped a secret did its work.
  /refused by the [a-z' ]{1,40} screen\b/,
  // The Claude account ran out. The wording differs by the limit: session, weekly, monthly spend, credits.
  /usage limit|rate limit|hit your [\w' -]{0,40}limit|\b\d+-hour limit reached|out of (?:extra )?usage|credit balance is too low/i,
  // The model API was down or not reachable, or the Claude login ran out. Claude Code's own sentences.
  /\bAPI Error: (?:Repeated )?(?:401|403|429|5\d\d)\b|\bAPI Error: [^\n]{0,60}(?:connection|network|timed out)|overloaded_error|OAuth token has expired|Please run \/login/i,
  // A person closed the pull request, which is a no.
  /was closed without being merged/,
];

/** Bulig's own credential proxy said no. Claude Code reports it as a 401 of the model API, which it is not. */
const OWN_PROXY = /\brun token refused\b/;

/** Why a failed job failed, or undefined when it says nothing about Bulig: a person's no, a usage limit, a secret a screen stopped. */
export function signatureOf(stages: readonly Stage[]): Signature | undefined {
  const outOf = (s: Stage) => (s.output && typeof s.output === 'object' ? (s.output as Record<string, unknown>) : {});
  // A hand-over only runs after the tests or the review failed the job for good (ADR 0023). That failure is the reason, not this one.
  const s = stages.findLast((x) => x.name !== 'handover' && x.status === 'failed' && outOf(x).interrupted !== true);
  if (!s || !STAGE.test(s.name) || s.name.startsWith('approve-')) return undefined;
  const out = outOf(s);
  const why = `${text(out.error)}\n${text(out.refused)}\n${text(out.reason)}`;
  const kind = ((): Kind | undefined => {
    if (!OWN_PROXY.test(why) && NOT_A_FAULT.some((r) => r.test(why))) return undefined;
    if (Array.isArray(out.outOfScope) && out.outOfScope.length) return 'out-of-scope';
    if (out.scopeError) return 'no-scope';
    if ((Array.isArray(out.conflicts) && out.conflicts.length) || /merge conflict/i.test(why)) return 'conflict';
    if (s.name === 'checks' || /checks failing|has no checks/i.test(why)) return 'checks';
    if (/timed out|timeout/i.test(why)) return 'timeout';
    if (/\bENOENT\b|command not found/.test(why)) return 'missing-tool';
    if (out.verdict === 'FAIL' && !out.error) return 'rejected';
    return 'error';
  })();
  return kind && { stage: s.name, kind };
}

const TITLE = /^\[draft\] Self-diagnosis: .*\(([a-z][a-z0-9-]*:[a-z-]+)\)$/;
/** The signature a job made by this plugin is about, or undefined for any other job. */
export const ownSignature = (job: Pick<Job, 'title'>): string | undefined => TITLE.exec(job.title)?.[1];

export interface Limits {
  /** Failed jobs with one signature before it is worth a job. */
  minJobs: number;
  /** How far back failed jobs count. */
  windowDays: number;
  /** How long a signature is left alone after a job was made for it, whatever became of that job. */
  quietDays: number;
}

export interface Finding extends Signature {
  jobs: Job[];
}

/** The one thing to look at now, or undefined. One job of ours at a time: while one is open, there is nothing to propose. */
export function pick(failed: ReadonlyArray<{ job: Job; signature: Signature | undefined }>, all: readonly Job[], now: number, limits: Limits): Finding | undefined {
  const own = all.filter((j) => ownSignature(j) !== undefined);
  if (own.some((j) => !['done', 'failed', 'cancelled'].includes(j.status))) return undefined;
  const quiet = new Set(own.filter((j) => now - Date.parse(j.createdAt) < limits.quietDays * DAY_MS).map(ownSignature));
  const found = new Map<string, Finding>();
  for (const { job, signature } of failed) {
    if (!signature || !countable(job, now, limits) || quiet.has(nameOf(signature))) continue;
    const f = found.get(nameOf(signature)) ?? { ...signature, jobs: [] };
    f.jobs.push(job);
    found.set(nameOf(signature), f);
  }
  return [...found.values()].filter((f) => f.jobs.length >= limits.minJobs).sort((a, b) => b.jobs.length - a.jobs.length || nameOf(a).localeCompare(nameOf(b)))[0];
}

/** A failed job counts when it is recent, not a test job and not a draft (ours included). */
export const countable = (job: Job, now: number, limits: Limits): boolean =>
  job.status === 'failed' && now - Date.parse(job.updatedAt) < limits.windowDays * DAY_MS && !SYNTHETIC.test(job.title) && !isDraftTitle(job.title);

export function jobFor(f: Finding, limits: Limits): { title: string; body: string } {
  const repos = new Set(f.jobs.map((j) => j.repo)).size;
  return {
    title: `${DRAFT_PREFIX} Self-diagnosis: the ${f.stage} stage keeps failing (${nameOf(f)})`,
    body: [
      `In the last ${limits.windowDays} days ${f.jobs.length} jobs on ${repos} ${repos === 1 ? 'repository' : 'repositories'} ended the same way: the ${f.stage} stage ${KINDS[f.kind]}.`,
      '',
      'Bulig wrote this task itself, from its own record. This repository is its source. Find the most likely cause in how Bulig runs that stage (its prompt, the feedback a retry gets, how the result is read, the limits set on it) and make one small fix with a test that fails without it.',
      '',
      'If the code gives no sign of a cause, say so in the plan and do not invent one: a person reads the plan before anything is built. Do not loosen a gate, a screen, the scope guard or an approval to make the failure go away.',
      '',
      `Jobs: ${f.jobs.map((j) => j.id.slice(0, 8)).join(', ')}`,
    ].join('\n'),
  };
}
