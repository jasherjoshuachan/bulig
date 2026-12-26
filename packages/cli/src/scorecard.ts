import { parseArgs } from 'node:util';
import type { Store } from '@bulig/core';
import type { Stage } from '@bulig/plugin-sdk';
import { DEFAULT_DAYS, MAX_DAYS, NOT_HERE, buildScorecard, duration, type Scorecard } from './scorecard-record.ts';
import type { Io } from './commands.ts';

export interface ScorecardDeps {
  /** Opens the store the config names, runs `fn`, closes it. Read-only use only. */
  readStore<T>(io: Io, fn: (store: Store) => Promise<T>): Promise<T>;
  UserError: new (message: string) => Error;
}

const USAGE = 'usage: bulig scorecard [--days <n>] [--md | --json]';

const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - s.length));
const date = (iso: string) => iso.slice(0, 10);

/** `bulig scorecard`: how the system did, from the record (ADR 0018). It reads, and writes nothing. */
export async function cmdScorecard(args: string[], io: Io, deps: ScorecardDeps): Promise<number> {
  let values: { days?: string; md?: boolean; json?: boolean };
  try {
    ({ values } = parseArgs({ args, options: { days: { type: 'string' }, md: { type: 'boolean' }, json: { type: 'boolean' } }, strict: true }));
  } catch (err) {
    throw new deps.UserError(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
  }
  if (values.md && values.json) throw new deps.UserError(USAGE);
  const days = values.days === undefined ? DEFAULT_DAYS : Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) throw new deps.UserError(`--days must be a whole number from 1 to ${MAX_DAYS}`);
  const now = (io as Io & { now?: () => Date }).now?.() ?? new Date();

  const card = await deps.readStore(io, async (store) => {
    const jobs = await store.listJobs();
    const stages = new Map<string, Stage[]>();
    for (const j of jobs) stages.set(j.id, await store.listStages(j.id));
    return buildScorecard({ jobs, stages, events: await store.eventsAfter(0), now, days });
  });
  io.out(values.json ? JSON.stringify(card, null, 2) : values.md ? asMarkdown(card) : asText(card));
  return 0;
}

const jobsLine = ({ jobs: j }: Scorecard) =>
  `${j.ended} job${j.ended === 1 ? '' : 's'} ended: ${j.done} done, ${j.failed} failed, ${j.cancelled} cancelled.${j.synthetic ? ` ${j.synthetic} test job${j.synthetic === 1 ? '' : 's'} left out.` : ''}`;

export function asText(card: Scorecard): string {
  const wide = Math.max(...card.rows.map((r) => r.label.length)) + 2;
  return [
    `scorecard  ${date(card.from)} to ${date(card.to)} (${card.days} days)`,
    jobsLine(card),
    '',
    `${pad('measure', wide)}${pad('value', 12)}${pad('bar', 6)}result`,
    ...card.rows.map((r) => `${pad(r.label, wide)}${pad(r.value, 12)}${pad(r.bar ?? '-', 6)}${r.mark === 'info' ? '-' : r.mark}`),
    ...(card.weeks.length ? ['', `${pad('week of', 12)}${pad('ended', 7)}${pad('done', 6)}${pad('cost', 10)}median work`] : []),
    ...card.weeks.map((w) => `${pad(w.start, 12)}${pad(String(w.ended), 7)}${pad(String(w.done), 6)}${pad(`$${w.costUsd.toFixed(2)}`, 10)}${duration(w.workMs)}`),
    '',
    'not in the record:',
    ...NOT_HERE.map((l) => `  ${l}`),
  ].join('\n');
}

/** The page to publish. It holds counts, times and costs only: no title, repository, id or anything a model wrote. */
export function asMarkdown(card: Scorecard): string {
  return [
    '# Bulig scorecard',
    '',
    `${date(card.from)} to ${date(card.to)} (${card.days} days). ${jobsLine(card)}`,
    '',
    '| Measure | Value | Bar | Result |',
    '|---|---|---|---|',
    ...card.rows.map((r) => `| ${r.label} | ${r.value} | ${r.bar ?? '-'} | ${r.mark === 'info' ? '-' : r.mark} |`),
    ...(card.weeks.length ? ['', '| Week of | Jobs ended | Done | Model cost | Median working time |', '|---|---|---|---|---|'] : []),
    ...card.weeks.map((w) => `| ${w.start} | ${w.ended} | ${w.done} | $${w.costUsd.toFixed(2)} | ${duration(w.workMs)} |`),
    '',
    'Not in the record, so not measured here:',
    '',
    ...NOT_HERE.map((l) => `- ${l}`),
  ].join('\n');
}
