import type { BuligEvent, Job, Stage } from '@bulig/plugin-sdk';
import { WARNING_FALSE, isSynthetic, verdictOf } from './gates-record.ts';

/**
 * The scorecard (ADR 0018): how the system did, worked out from the record alone. Nothing here touches a store or a clock: it takes the
 * jobs, their stages and the events, and counts. Every number is a count, a time or a cost. No title, repository, id or model text is
 * ever part of the result, so a scorecard can be shown to anyone without a second look.
 */

const DAY_MS = 86_400_000;
export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 3650;

/** Stages that change the job's files. One of these after the review means the review did not judge what was merged. */
const EDITS = new Set(['build', 'sync', 'test', 'docs']);
/** The stages a model runs. */
const MODEL_STAGES = new Set(['plan', 'critique', 'build', 'test', 'docs', 'review']);
const CANARY_KINDS = new Set(['canary', 'canary-marker']);

export type Mark = 'met' | 'missed' | 'no data' | 'info';

export interface Row {
  id: string;
  label: string;
  value: string;
  /** What the value should be, or undefined for a row that only informs. */
  bar?: string;
  mark: Mark;
}

export interface Week {
  /** The Monday the week starts on, UTC, as YYYY-MM-DD. */
  start: string;
  ended: number;
  done: number;
  costUsd: number;
  /** Median over the week's ended jobs, in ms: every stage's own time, without the waits for a person. */
  workMs: number;
}

export interface Scorecard {
  days: number;
  from: string;
  to: string;
  jobs: { ended: number; done: number; failed: number; cancelled: number; synthetic: number };
  rows: Row[];
  weeks: Week[];
}

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const out = (s: Stage) => asRecord(s.output);
const isAsk = (s: Stage) => s.name.startsWith('approve-');
const spent = (s: Stage) => (s.endedAt ? Math.max(0, Date.parse(s.endedAt) - Date.parse(s.startedAt)) : 0);
const sum = (n: number[]) => n.reduce((a, b) => a + b, 0);

export function median(values: readonly number[]): number {
  if (!values.length) return 0;
  const v = [...values].sort((a, b) => a - b);
  const mid = v.length >> 1;
  return v.length % 2 ? v[mid]! : (v[mid - 1]! + v[mid]!) / 2;
}

/** The Monday (UTC) of the week `at` falls in. */
export function weekOf(at: string): string {
  const d = new Date(at);
  const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return new Date(monday).toISOString().slice(0, 10);
}

/**
 * Was the commit that was merged the one a reviewer passed? Read from the stages in order: the last PR before the merge, the last review
 * before that PR, and the last docs commit before that review. The review must have said PASS, nothing may have edited the code between
 * it and the PR, and the PR's head must be the docs commit. Anything missing is a no.
 */
export function reviewedAtHead(stages: readonly Stage[]): boolean {
  const lastBefore = (end: number, ok: (s: Stage) => boolean) => stages.slice(0, Math.max(0, end)).findLastIndex(ok);
  const passed = (name: string) => (s: Stage) => s.name === name && s.status === 'passed';
  const merge = lastBefore(stages.length, passed('merge'));
  const pr = lastBefore(merge, passed('pr'));
  const review = lastBefore(pr, (s) => s.name === 'review');
  const docs = lastBefore(review, passed('docs'));
  if (docs < 0) return false;
  const verdict = stages[review]!;
  const head = out(stages[pr]!).headSha;
  return (
    verdict.status === 'passed' &&
    out(verdict).verdict === 'PASS' &&
    !stages.slice(review + 1, pr).some((s) => EDITS.has(s.name)) &&
    typeof head === 'string' &&
    head !== '' &&
    head === out(stages[docs]!).sha
  );
}

/**
 * The PR was merged, but not at the approved commit (someone merged it on GitHub). The github plugin reports that as a failed merge, and its
 * sentence is all the record has.
 */
const mergedElsewhere = (s: Stage) => s.name === 'merge' && s.status === 'failed' && /was merged at \S+, not the approved/.test(String(out(s).error ?? ''));

const TERMINAL = new Set<Job['status']>(['done', 'failed', 'cancelled']);
const share = (n: number, of: number) => `${n} of ${of}`;

/** A row with a bar: met when `bad` is 0, and "no data" when there was nothing to judge. */
const judged = (id: string, label: string, value: string, bar: string, bad: number, of: number): Row => ({
  id,
  label,
  value: of ? value : '-',
  bar,
  mark: of === 0 ? 'no data' : bad === 0 ? 'met' : 'missed',
});

/** `stages` maps a job id to its stages, oldest first. Jobs that ended in the `days` before `now` count; test jobs do not. */
export function buildScorecard(input: { jobs: readonly Job[]; stages: ReadonlyMap<string, readonly Stage[]>; events: readonly BuligEvent[]; now: Date; days: number }): Scorecard {
  const { jobs, stages, events, now, days } = input;
  const from = now.getTime() - days * DAY_MS;
  const inside = (at: string) => Date.parse(at) > from && Date.parse(at) <= now.getTime();

  // A job ends with its last stage. `updatedAt` stands in for one that ended before it had any.
  const ofJob = (j: Job) => stages.get(j.id) ?? [];
  const endOf = (j: Job) => ofJob(j).reduce((last, s) => (s.endedAt && s.endedAt > last ? s.endedAt : last), '') || j.updatedAt;
  const recent = jobs.filter((j) => TERMINAL.has(j.status) && inside(endOf(j)));
  const ended = recent.filter((j) => !isSynthetic(j));
  const all = ended.flatMap(ofJob);

  const merged = ended.filter((j) => ofJob(j).some((s) => (s.name === 'merge' && s.status === 'passed') || mergedElsewhere(s)));
  const reviewed = merged.filter((j) => !ofJob(j).some(mergedElsewhere) && reviewedAtHead(ofJob(j))).length;

  const prsOf = (j: Job) => new Set(ofJob(j).filter((s) => s.name === 'pr' && s.status === 'passed').map((s) => out(s).number)).size;
  const withPr = ended.filter((j) => prsOf(j) > 0);
  const doubled = withPr.filter((j) => prsOf(j) > 1).length;

  // A stage whose worker or kernel died is closed as interrupted and run again. It was picked up when a later try of the same stage exists.
  // Jobs still open count here: a stage that was cut off and never picked up is what keeps a job open.
  const open = jobs.filter((j) => !TERMINAL.has(j.status) && !isSynthetic(j) && ofJob(j).some((s) => out(s).interrupted === true && inside(s.endedAt ?? s.startedAt)));
  const cut = [...ended, ...open].flatMap((j) => ofJob(j).flatMap((s, i, list) => (out(s).interrupted === true ? [list.slice(i + 1).some((x) => x.name === s.name && out(x).interrupted !== true)] : [])));
  const pickedUp = cut.filter(Boolean).length;

  const synthetic = new Set(jobs.filter(isSynthetic).map((j) => j.id));
  const window = events.filter((e) => inside(e.at) && !(e.jobId && synthetic.has(e.jobId)));
  const verdicts = window.map(verdictOf).filter((v) => v !== undefined);
  // A mark may be made long after the warning, so every mark in the log counts, not only the window's.
  const wrong = new Set(events.filter((e) => e.type === WARNING_FALSE).map((e) => asRecord(e.payload).target));
  const found = verdicts.filter((v) => v.warned && !wrong.has(v.eventId));
  const stopped = found.filter((v) => v.blocked).length;
  const unbacked = found.length - stopped;

  const kindsOf = (e: BuligEvent) => asRecord(asRecord(e.payload).screen).kinds;
  // Each door records its own hit, so one secret that two doors stopped counts twice.
  const canaries = window.filter((e) => [kindsOf(e)].flat().some((k) => CANARY_KINDS.has(k as string))).length;

  // By name, not by cost: a stage that failed often has no cost on record. One cut off by a restart was not a try.
  const firsts = all.filter((s) => MODEL_STAGES.has(s.name) && s.attempt === 1 && s.status !== 'running' && out(s).interrupted !== true);
  const firstPassed = firsts.filter((s) => s.status === 'passed').length;
  const costOf = (j: Job) => sum(ofJob(j).map((s) => out(s).costUsd).filter((c): c is number => typeof c === 'number' && Number.isFinite(c)));
  const workOf = (j: Job) => sum(ofJob(j).filter((s) => !isAsk(s)).map(spent));
  const waitOf = (j: Job) => sum(ofJob(j).filter(isAsk).map(spent));
  const count = (status: Job['status']) => ended.filter((j) => j.status === status).length;
  const info = (id: string, label: string, value: string, of: number): Row => ({ id, label, value: of ? value : '-', mark: of ? 'info' : 'no data' });

  const weeks = new Map<string, Job[]>();
  for (const j of ended) {
    const w = weekOf(endOf(j));
    weeks.set(w, [...(weeks.get(w) ?? []), j]);
  }

  return {
    days,
    from: new Date(from).toISOString(),
    to: now.toISOString(),
    jobs: { ended: ended.length, done: count('done'), failed: count('failed'), cancelled: count('cancelled'), synthetic: recent.length - ended.length },
    rows: [
      judged('reviewed', 'Merged changes that passed review at the exact commit merged', share(reviewed, merged.length), 'all', merged.length - reviewed, merged.length),
      judged('claims', 'Gate checks that let through a claim or promise the record does not back', share(unbacked, verdicts.length), '0', unbacked, verdicts.length),
      judged('one-pr', 'Jobs that opened more than one pull request for their change', share(doubled, withPr.length), '0', doubled, withPr.length),
      judged('recovered', 'Stages cut off by a crash or restart that were picked up again', share(pickedUp, cut.length), 'all', cut.length - pickedUp, cut.length),
      info('stopped', 'Gate checks that stopped a stage for such a claim or promise', share(stopped, verdicts.length), verdicts.length),
      { id: 'canaries', label: 'Times a door stopped a planted secret', value: String(canaries), mark: 'info' },
      info('done', 'Jobs that ended done', share(count('done'), ended.length), ended.length),
      info('first-try', 'Model stages that passed on the first try', share(firstPassed, firsts.length), firsts.length),
      info('cost', 'Median model cost per job', `$${median(ended.map(costOf)).toFixed(2)}`, ended.length),
      info('work', 'Median working time per job', duration(median(ended.map(workOf))), ended.length),
      info('wait', 'Median time a job waited for a person', duration(median(ended.map(waitOf))), ended.length),
    ],
    weeks: [...weeks]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([start, js]) => ({ start, ended: js.length, done: js.filter((j) => j.status === 'done').length, costUsd: sum(js.map(costOf)), workMs: median(js.map(workOf)) })),
  };
}

/** "45 s", "12 min", "3.4 h", "2.1 days". */
export function duration(ms: number): string {
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < DAY_MS) return `${(ms / 3_600_000).toFixed(1)} h`;
  return `${(ms / DAY_MS).toFixed(1)} days`;
}

/** What the record cannot say, named on every scorecard so a missing row is not read as a good one. */
export const NOT_HERE = [
  'Restore from backup: the restore drill in the deploy kit measures it.',
  'Attack suite: `scripts/verify.sh` runs it on every change and fails on one leak or one unauthorized action.',
  'A pull request someone merged on GitHub at another commit while its checks were still awaited: the record says only that its head moved.',
];
