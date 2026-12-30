import { parseArgs } from 'node:util';
import type { Store } from '@bulig/core';
import { ARMS, experimentExists, loadExperiment } from '@bulig/pipeline-dev';
import type { Stage } from '@bulig/plugin-sdk';
import { ALPHA, COST_LIMIT, firstRequests, judge, type ExperimentResult, type Guard } from './experiment-record.ts';
import type { Io } from './commands.ts';

export interface ExperimentDeps {
  /** Opens the store the config names, runs `fn`, closes it. Read-only use only. */
  readStore<T>(io: Io, fn: (store: Store) => Promise<T>): Promise<T>;
  UserError: new (message: string) => Error;
}

const USAGE = 'usage: bulig experiment <name> [--json]';

const HELD: Record<Guard, string> = {
  'warned-checks': 'more gate checks warned per checked job than with the current wording',
  cost: `the median cost is over ${COST_LIMIT} times the current one`,
  'gates-unknown': 'a gate checked fewer than half of the judged jobs in an arm, so the warned checks cannot be compared',
  'cost-unknown': 'the cost is on record for fewer than half of the judged jobs in an arm, so the costs cannot be compared',
};

const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - s.length));
const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** `bulig experiment <name>`: compare the two wordings (ADR 0020). It writes no job and no event (opening an older SQLite store still updates its tables). Exit code 0 only for "promote". */
export async function cmdExperiment(args: string[], io: Io, deps: ExperimentDeps): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({ args, options: { json: { type: 'boolean' } }, allowPositionals: true, strict: true });
  } catch (err) {
    throw new deps.UserError(`${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
  }
  const [name, ...extra] = parsed.positionals;
  if (!name || extra.length) throw new deps.UserError(USAGE);
  // The files of this checkout say which version is judged. A folder that is gone is told apart from a broken one.
  let spec;
  try {
    spec = experimentExists(name) ? loadExperiment(name) : undefined;
  } catch (err) {
    throw new deps.UserError(err instanceof Error ? err.message : String(err));
  }

  const report = await deps.readStore(io, async (store) => {
    const jobs = await store.listJobs();
    const events = await store.eventsAfter(0);
    if (!spec) {
      const n = firstRequests(events, jobs, name).first.length;
      throw new deps.UserError(
        `there is no folder for experiment "${name}" in this checkout (promoted, removed or never there), so there is nothing to judge it by. ${count(n, 'job')} on record ran under that name.`,
      );
    }
    const stages = new Map<string, Stage[]>();
    for (const j of jobs) stages.set(j.id, await store.listStages(j.id));
    return judge({ name, hash: spec.hash, jobsPerArm: spec.jobsPerArm, jobs, stages, events });
  });
  io.out(parsed.values.json ? JSON.stringify(report, null, 2) : asText(report));
  return report.answer === 'promote' ? 0 : 1;
}

export function asText(r: ExperimentResult): string {
  const judged = r.p !== undefined;
  return [
    `experiment  ${r.experiment} (version ${r.hash})`,
    `answer      ${r.answer}`,
    '',
    `${pad('arm', 10)}${pad('jobs', 7)}${pad(`ended of first ${r.jobsPerArm}`, 22)}${judged ? `${pad('clean', 8)}${pad('warned checks', 15)}${pad('gate checked', 14)}${pad('cost known', 12)}median cost` : ''}`.trimEnd(),
    ...ARMS.map((a) => {
      const x = r.arms[a];
      return `${pad(a, 10)}${pad(String(x.jobs), 7)}${pad(String(x.ended), 22)}${judged ? `${pad(String(x.clean), 8)}${pad(String(x.warnedChecks), 15)}${pad(String(x.gateChecked), 14)}${pad(String(x.costKnown), 12)}${x.medianCostUsd === undefined ? '-' : `$${x.medianCostUsd.toFixed(2)}`}` : ''}`.trimEnd();
    }),
    ...(judged ? ['', `more often clean by chance alone: p = ${r.p!.toFixed(4)} (one-sided exact test, the bar is ${ALPHA})`] : []),
    ...(r.guards ?? []).map((g) => `guard: ${HELD[g]}`),
    ...(r.noGate ? ['no gate checked these jobs, so the warned checks guard had nothing to compare'] : []),
    ...(r.otherVersions ? [`${count(r.otherVersions, 'job')} ran under other versions of this experiment, not counted`] : []),
    ...(r.mixed ? [`${count(r.mixed, 'job')} left out: the stage also ran under other wording`] : []),
  ].join('\n');
}
