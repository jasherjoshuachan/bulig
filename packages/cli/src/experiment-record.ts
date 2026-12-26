import { ARMS, type Arm } from '@bulig/pipeline-dev';
import type { BuligEvent, Job, Stage } from '@bulig/plugin-sdk';
import { WARNING_FALSE, isSynthetic, verdictOf } from './gates-record.ts';

/**
 * Judging a prompt experiment from the record (ADR 0020). Nothing here touches a store or a file: it takes the jobs, their stages, the
 * events and the version to judge, and counts. The result holds counts, costs, the experiment's name and its hash, and nothing else:
 * no title, repository or model text.
 */

export const ALPHA = 0.05;
/** The new wording may cost this much more per job (median) before the cost guard holds it back. */
export const COST_LIMIT = 1.25;

/** The stages a model runs. A second try at any of them means the job did not go through clean. */
const MODEL_STAGES = ['plan', 'critique', 'build', 'test', 'docs', 'review'];
const ENDED = new Set<Job['status']>(['done', 'failed', 'cancelled']);

export type Answer = 'not enough jobs yet' | 'promote' | 'held by a guard' | 'keep the current prompt';

export interface ArmResult {
  /** Jobs of this arm that count, on record so far. */
  jobs: number;
  /** How many of the first jobs (up to the size) have ended. */
  ended: number;
  /** These three are left out until both arms have their jobs, so an early look has nothing to act on. */
  clean?: number;
  claims?: number;
  medianCostUsd?: number;
}

export interface ExperimentResult {
  experiment: string;
  hash: string;
  answer: Answer;
  jobsPerArm: number;
  arms: Record<Arm, ArmResult>;
  /** One-sided Fisher exact test that the new wording goes through clean more often. */
  p?: number;
  /** The guards the new wording is worse on. */
  guards?: Array<'claims' | 'cost'>;
  /** No gate checked any of the judged jobs, so the claims guard had nothing to compare. */
  noGate?: true;
  /** Jobs that ran under another version of this experiment. */
  otherVersions: number;
  /** Jobs whose stage also ran under other wording and would otherwise read as clean. */
  mixed: number;
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);

function median(values: number[]): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

/**
 * The chance of at least `newClean` clean jobs in the new arm when the wording makes no difference (the hypergeometric tail).
 * Worked in logarithms: the binomials of a few hundred do not fit in a number.
 */
export function fisherOneSided(newClean: number, newJobs: number, curClean: number, curJobs: number): number {
  const logFactorial = [0];
  for (let i = 1; i <= newJobs + curJobs; i++) logFactorial[i] = logFactorial[i - 1]! + Math.log(i);
  const choose = (n: number, k: number) => logFactorial[n]! - logFactorial[k]! - logFactorial[n - k]!;
  const clean = newClean + curClean;
  let p = 0;
  for (let k = newClean; k <= Math.min(newJobs, clean); k++) p += Math.exp(choose(newJobs, k) + choose(curJobs, clean - k) - choose(newJobs + curJobs, clean));
  return Math.min(1, p);
}

/** The job ended done and no model stage needed a second try. A try cut off by a restart is not a try. */
const wentClean = (job: Job, stages: readonly Stage[]): boolean =>
  job.status === 'done' && MODEL_STAGES.every((name) => stages.filter((s) => s.name === name && asRecord(s.output).interrupted !== true).length <= 1);

/** The pipeline's requests, oldest first, each with the experiment mark it carried. Another source's look-alike does not count. */
function requestsOf(events: readonly BuligEvent[]) {
  return events
    .filter((e) => e.type === 'stage.requested' && e.source === 'pipeline-dev' && e.jobId)
    .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    .map((e) => {
      const p = asRecord(e.payload);
      const mark = asRecord(p.experiment);
      return { jobId: e.jobId!, stage: p.stage, name: mark.name, arm: mark.arm, hash: mark.hash };
    });
}

/** The first request of each job under the experiment, by the order they were asked for. Test jobs are left out. */
export function firstRequests(events: readonly BuligEvent[], jobs: readonly Job[], name: string) {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const all = requestsOf(events);
  const first = new Map<string, (typeof all)[number] & { job: Job }>();
  for (const r of all) {
    const job = byId.get(r.jobId);
    if (r.name === name && job && !isSynthetic(job) && !first.has(r.jobId)) first.set(r.jobId, { ...r, job });
  }
  return { first: [...first.values()], all };
}

export function judge(input: {
  name: string;
  hash: string;
  jobsPerArm: number;
  jobs: readonly Job[];
  stages: ReadonlyMap<string, readonly Stage[]>;
  events: readonly BuligEvent[];
}): ExperimentResult {
  const { name, hash, jobsPerArm, jobs, stages, events } = input;
  const { first, all } = firstRequests(events, jobs, name);
  const stagesOfJob = (id: string) => stages.get(id) ?? [];
  let mixed = 0;
  const counted: Record<Arm, Job[]> = { current: [], new: [] };
  for (const r of first) {
    if (r.hash !== hash || !ARMS.includes(r.arm as Arm)) continue;
    // The experiment was switched on, off or edited while this job's stage was still being tried. A job that needed a second try is not
    // clean whatever the wording, so it stays. One that would read as clean may owe that to the other wording, so it does not count.
    const other = all.some((x) => x.jobId === r.jobId && x.stage === r.stage && (x.name !== name || x.hash !== r.hash || x.arm !== r.arm));
    if (other && wentClean(r.job, stagesOfJob(r.jobId))) mixed++;
    else counted[r.arm as Arm].push(r.job);
  }
  const sample = (arm: Arm) => counted[arm].slice(0, jobsPerArm);
  const armResult = (arm: Arm): ArmResult => ({ jobs: counted[arm].length, ended: sample(arm).filter((j) => ENDED.has(j.status)).length });
  const result: ExperimentResult = {
    experiment: name,
    hash,
    answer: 'not enough jobs yet',
    jobsPerArm,
    arms: { current: armResult('current'), new: armResult('new') },
    otherVersions: first.filter((r) => r.hash !== hash).length,
    mixed,
  };
  if (ARMS.some((a) => result.arms[a].ended < jobsPerArm)) return result;

  // A mark may be made long after the warning, so every mark in the log counts.
  const wrong = new Set(events.filter((e) => e.type === WARNING_FALSE).map((e) => asRecord(e.payload).target));
  const verdicts = events.map(verdictOf).filter((v) => v !== undefined);
  for (const arm of ARMS) {
    const ids = new Set(sample(arm).map((j) => j.id));
    Object.assign(result.arms[arm], {
      clean: sample(arm).filter((j) => wentClean(j, stagesOfJob(j.id))).length,
      claims: verdicts.filter((v) => ids.has(v.jobId) && v.warned && !wrong.has(v.eventId)).length,
      medianCostUsd: median(sample(arm).map((j) => sum(stagesOfJob(j.id).map((s) => asRecord(s.output).costUsd).filter((c): c is number => typeof c === 'number' && Number.isFinite(c))))),
    });
  }
  const judged = new Set(ARMS.flatMap((a) => sample(a).map((j) => j.id)));
  if (!verdicts.some((v) => judged.has(v.jobId))) result.noGate = true;
  const { current, new: next } = result.arms;
  result.p = fisherOneSided(next.clean!, jobsPerArm, current.clean!, jobsPerArm);
  result.guards = [...(next.claims! > current.claims! ? ['claims' as const] : []), ...(next.medianCostUsd! > COST_LIMIT * current.medianCostUsd! ? ['cost' as const] : [])];
  // The small slack is for a p that is exactly the bar (3 of 3 against 0 of 3) and comes out a hair above it.
  const better = result.p <= ALPHA + 1e-12;
  result.answer = !better ? 'keep the current prompt' : result.guards.length ? 'held by a guard' : 'promote';
  return result;
}
