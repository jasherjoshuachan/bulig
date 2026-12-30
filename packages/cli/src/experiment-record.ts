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
  /** The rest is left out until both arms have their jobs, so an early look has nothing to act on. */
  clean?: number;
  /** Gate checks that warned: one per warned verdict, however many lines it holds (the gates cap their lines). */
  warnedChecks?: number;
  /** Jobs a gate checked at all. */
  gateChecked?: number;
  /** Jobs whose whole cost is on record, and the median over those only. No median when there are none. */
  costKnown?: number;
  medianCostUsd?: number;
}

export type Guard = 'warned-checks' | 'cost' | 'gates-unknown' | 'cost-unknown';

export interface ExperimentResult {
  experiment: string;
  hash: string;
  answer: Answer;
  jobsPerArm: number;
  arms: Record<Arm, ArmResult>;
  /** One-sided Fisher exact test that the new wording goes through clean more often. */
  p?: number;
  /** The guards that hold the new wording: it is worse on them, or the record is too thin to say. */
  guards?: Guard[];
  /** No gate checked any of the judged jobs (gates off), so the warned checks guard had nothing to compare. */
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

/** The model stage tries on record. A try cut off by a restart is not a try. */
const triesOf = (stages: readonly Stage[]) => stages.filter((s) => MODEL_STAGES.includes(s.name) && asRecord(s.output).interrupted !== true);

/**
 * The merge did not hold: the host said the deploy failed, the live check kept failing, or a revert was asked for. The same evidence that
 * makes the pipeline offer a revert. A look that timed out, could not run, was cut off or was stopped says nothing about the change.
 */
const brokeAfterMerge = (stages: readonly Stage[]) =>
  stages.some(
    (s) => s.name === 'revert' || (s.status === 'failed' && ((s.name === 'deploy' && asRecord(s.output).kind === 'failed') || (s.name === 'live' && asRecord(s.output).kind === 'failing'))),
  );

/** The job ended done, no model stage needed a second try, and nothing after the merge went wrong. */
const wentClean = (job: Job, stages: readonly Stage[]): boolean => {
  const tried = triesOf(stages).map((s) => s.name);
  return job.status === 'done' && new Set(tried).size === tried.length && !brokeAfterMerge(stages);
};

/** The job's model cost, or undefined when any try has none on record: a missing cost is not a cost of nothing. */
function costOf(stages: readonly Stage[]): number | undefined {
  const costs = triesOf(stages).map((s) => asRecord(s.output).costUsd);
  return costs.length && costs.every((c): c is number => typeof c === 'number' && Number.isFinite(c)) ? sum(costs as number[]) : undefined;
}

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
    // The experiment was switched on, off or edited while this job's stage was still being tried. A job that would read as clean may owe
    // that to the other wording, so it does not count. One that would not stays counted against the arm it started in, although either
    // wording may have caused it: dropping bad results would flatter that arm.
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
    const mine = verdicts.filter((v) => ids.has(v.jobId));
    const costs = sample(arm).map((j) => costOf(stagesOfJob(j.id))).filter((c) => c !== undefined);
    Object.assign(result.arms[arm], {
      clean: sample(arm).filter((j) => wentClean(j, stagesOfJob(j.id))).length,
      warnedChecks: mine.filter((v) => v.warned && !wrong.has(v.eventId)).length,
      gateChecked: new Set(mine.map((v) => v.jobId)).size,
      costKnown: costs.length,
      ...(costs.length && { medianCostUsd: median(costs) }),
    });
  }
  const { current, new: next } = result.arms;
  const thin = (n: (a: ArmResult) => number) => ARMS.some((a) => n(result.arms[a]) * 2 < jobsPerArm);
  const gatesOff = current.gateChecked === 0 && next.gateChecked === 0;
  if (gatesOff) result.noGate = true;
  result.p = fisherOneSided(next.clean!, jobsPerArm, current.clean!, jobsPerArm);
  const guards: Array<[Guard, boolean]> = [
    // Per checked job, so an arm in which fewer jobs were checked does not look better for it. Multiplied out: no arm divides by zero.
    ['warned-checks', next.warnedChecks! * current.gateChecked! > current.warnedChecks! * next.gateChecked!],
    ['cost', current.medianCostUsd !== undefined && next.medianCostUsd !== undefined && next.medianCostUsd > COST_LIMIT * current.medianCostUsd],
    ['gates-unknown', !gatesOff && thin((a) => a.gateChecked!)],
    ['cost-unknown', thin((a) => a.costKnown!)],
  ];
  result.guards = guards.filter(([, holds]) => holds).map(([g]) => g);
  // The small slack is for a p that is exactly the bar (3 of 3 against 0 of 3) and comes out a hair above it.
  const better = result.p <= ALPHA + 1e-12;
  result.answer = !better ? 'keep the current prompt' : result.guards.length ? 'held by a guard' : 'promote';
  return result;
}
