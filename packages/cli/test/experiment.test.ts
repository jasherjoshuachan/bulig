import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { BuligEvent, Job, Stage } from '@bulig/plugin-sdk';
import { EXPERIMENTS, armOf, loadExperiment, type Arm } from '../../../plugins/pipeline-dev/src/experiments.ts';
import { templateOf } from '../../../plugins/pipeline-dev/src/prompts.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, raw, settle, type Sent } from '../../../plugins/pipeline-dev/test/harness.ts';
import { fisherOneSided, judge } from '../src/experiment-record.ts';
import { asText } from '../src/experiment.ts';
import { runCli, type Io } from '../src/index.ts';

const MARK = 'VARIANT WORDING.';
const root = mkdtempSync(join(tmpdir(), 'bulig-exp-cli-'));
const shipped = EXPERIMENTS.dir;
beforeAll(() => {
  EXPERIMENTS.dir = join(root, 'experiments');
  mkdirSync(join(EXPERIMENTS.dir, 'try'), { recursive: true });
  writeFileSync(join(EXPERIMENTS.dir, 'try', 'experiment.json'), JSON.stringify({ stage: 'plan', jobsPerArm: 3, why: 'x' }));
  writeFileSync(join(EXPERIMENTS.dir, 'try', 'prompt.md'), `${templateOf('plan')}\n${MARK}`);
});
afterAll(() => {
  EXPERIMENTS.dir = shipped;
  rmSync(root, { recursive: true, force: true });
});

describe('the exact test', () => {
  it.each<[number, number, number, number, number]>([
    [3, 4, 1, 4, 17 / 70], // the tea tasting table
    [4, 4, 0, 4, 1 / 70],
    [3, 3, 0, 3, 1 / 20],
    [10, 10, 5, 10, 252 / 15504],
    [0, 5, 5, 5, 1],
  ])('%i of %i against %i of %i', (a, n, b, m, p) => expect(fisherOneSided(a, n, b, m)).toBeCloseTo(p, 10));

  it('does not overflow at a few hundred', () => {
    expect(fisherOneSided(300, 300, 0, 300)).toBeGreaterThan(0);
    expect(fisherOneSided(300, 300, 0, 300)).toBeLessThan(1e-100);
    expect(fisherOneSided(200, 400, 200, 400)).toBeCloseTo(0.528, 2);
  });
});

// ---------- hand-built records, for the rules one at a time ----------

let n = 0;
interface Made {
  arm: Arm;
  /** Build tries: 2 means not clean. */
  tries?: number;
  interrupted?: boolean;
  /** null: a try with no cost on record. */
  cost?: number | null;
  warn?: boolean;
  /** A gate checked the job and had nothing to say. */
  checked?: boolean;
  /** Stages after the build. */
  after?: Array<[name: string, status: Stage['status'], output?: Record<string, unknown>]>;
  status?: Job['status'];
  title?: string;
  hash?: string;
  /** A second request of the plan, under other wording. */
  then?: string | null;
}
function record(list: Made[], size = 3) {
  const jobs: Job[] = [];
  const stages = new Map<string, Stage[]>();
  const events: BuligEvent[] = [];
  const event = (type: string, source: string, jobId: string | undefined, payload: unknown) => {
    const e = { id: `e${++n}`, seq: n, type, source, payload, at: '2026-06-01T00:00:00.000Z', ...(jobId && { jobId }) } as BuligEvent;
    events.push(e);
    return e;
  };
  for (const m of list) {
    const id = `j${++n}`;
    jobs.push({ id, repo: '/srv/secret-repo', title: m.title ?? `private title ${id}`, body: '', status: m.status ?? 'done', createdAt: '', updatedAt: '' });
    const mark = { name: 'try', arm: m.arm, hash: m.hash ?? 'h1' };
    event('stage.requested', 'pipeline-dev', id, { stage: 'plan', prompt: 'model words', experiment: mark });
    if (m.then !== undefined) event('stage.requested', 'pipeline-dev', id, { stage: 'plan', ...(m.then && { experiment: { ...mark, hash: m.then } }) });
    const row = (name: string, output: Record<string, unknown>) => ({ id: `s${++n}`, jobId: id, name, status: 'passed' as const, attempt: 1, startedAt: '', endedAt: '', output });
    stages.set(id, [
      row('plan', { ...(m.cost !== null && { costUsd: m.cost ?? 1 }), result: 'model words' }),
      ...(m.interrupted ? [row('build', { interrupted: true })] : []),
      ...Array.from({ length: m.tries ?? 1 }, () => row('build', { costUsd: 0 })),
      ...(m.after ?? []).map(([name, status, output = {}]) => ({ ...row(name, output), status })),
    ]);
    if (m.checked) event('stage.checked', 'gate-evidence', id, { stage: 'plan', checked: true, unverified: [] });
    if (m.warn) event('stage.checked', 'gate-evidence', id, { stage: 'plan', checked: true, unverified: ['model words'] });
  }
  const run = () => judge({ name: 'try', hash: 'h1', jobsPerArm: size, jobs, stages, events });
  return { jobs, events, run, event };
}
const three = (arm: Arm, over: Partial<Made> = {}): Made[] => Array.from({ length: 3 }, () => ({ arm, ...over }));
const better = (current: Partial<Made> = {}, next: Partial<Made> = {}) => record([...three('current', { tries: 2, ...current }), ...three('new', next)]);

describe('the four answers', () => {
  it('promotes when the new wording is clean more often and neither guard is worse', () => {
    expect(better().run()).toMatchObject({ answer: 'promote', p: expect.closeTo(0.05, 10), guards: [], arms: { current: { jobs: 3, ended: 3, clean: 0 }, new: { clean: 3 } } });
  });

  it('keeps the current prompt when the gain could be chance', () => {
    expect(record([...three('current'), ...three('new')]).run().answer).toBe('keep the current prompt');
  });

  it('is held by each guard, and a cost at exactly the limit passes', () => {
    expect(better({ checked: true }, { warn: true }).run()).toMatchObject({ answer: 'held by a guard', guards: ['warned-checks'] });
    expect(better({}, { cost: 1.26 }).run()).toMatchObject({ answer: 'held by a guard', guards: ['cost'] });
    expect(better({}, { cost: 1.25 }).run().answer).toBe('promote');
  });

  it('compares warnings per checked job, so checking fewer jobs neither hides a worse rate nor makes the other arm look worse', () => {
    const arm = (a: Arm, tries: number, ...jobs: Array<Partial<Made>>) => jobs.map((j) => ({ arm: a, tries, ...j }));
    // Two warnings each, but the new wording warned in 2 of 2 checked jobs and the current one in 2 of 3.
    const hidden = record([...arm('current', 2, { warn: true }, { warn: true }, { checked: true }), ...arm('new', 1, { warn: true }, { warn: true }, {})]);
    expect(hidden.run()).toMatchObject({ answer: 'held by a guard', guards: ['warned-checks'], arms: { current: { warnedChecks: 2, gateChecked: 3 }, new: { warnedChecks: 2, gateChecked: 2 } } });
    // Every checked job warned in both: 3 against 2 is only one more job checked.
    const same = record([...arm('current', 2, { warn: true }, { warn: true }, {}), ...arm('new', 1, { warn: true }, { warn: true }, { warn: true })]);
    expect(same.run()).toMatchObject({ answer: 'promote', guards: [] });
  });

  it('a warning marked false does not count', () => {
    const r = better({ checked: true }, { warn: true });
    for (const e of r.events.filter((x) => x.type === 'stage.checked')) r.event('gates.warning.false', 'cli', undefined, { target: e.id });
    expect(r.run()).toMatchObject({ answer: 'promote', arms: { new: { warnedChecks: 0, gateChecked: 3 } } });
  });

  it('a cost that is not on record is not a cost of nothing', () => {
    const costs = (...list: Array<number | null>) => record([...three('current', { tries: 2 }), ...list.map((cost) => ({ arm: 'new' as const, cost }))]).run();
    // The median is over the jobs that have one: with two unknown, the one that is known is the median, not $0.
    const thin = costs(5, null, null);
    expect(thin).toMatchObject({ answer: 'held by a guard', guards: ['cost', 'cost-unknown'], arms: { new: { costKnown: 1, medianCostUsd: 5 } } });
    expect(asText(thin)).toContain('on record for fewer than half');
    const none = costs(null, null, null);
    expect(none).toMatchObject({ answer: 'held by a guard', guards: ['cost-unknown'], arms: { new: { costKnown: 0 } } });
    expect(none.arms.new).not.toHaveProperty('medianCostUsd');
    expect(costs(1, 1, null)).toMatchObject({ answer: 'promote', arms: { new: { costKnown: 2 } } });
    // One try without a cost makes the whole job's cost unknown.
    const retried = record([...three('current', { tries: 2, after: [['review', 'failed']] }), ...three('new')]).run();
    expect(retried).toMatchObject({ guards: ['cost-unknown'], arms: { current: { costKnown: 0 } } });
  });

  it('is held when gates checked too few of the judged jobs to compare', () => {
    const r = better({ checked: true }).run();
    expect(r).toMatchObject({ answer: 'held by a guard', guards: ['gates-unknown'], arms: { current: { gateChecked: 3 }, new: { gateChecked: 0 } } });
    expect(asText(r)).toContain('a gate checked fewer than half');
    const half = (k: number) => Array.from({ length: 3 }, (_, i) => i < k);
    const some = (k: number) => record([...three('current', { tries: 2, checked: true }), ...half(k).map((checked) => ({ arm: 'new' as const, checked }))]).run();
    expect(some(1).answer).toBe('held by a guard');
    expect(some(2).answer).toBe('promote');
  });

  it.each<[string, NonNullable<Made['after']>, number]>([
    ['the live check failed', [['deploy', 'passed'], ['live', 'failed', { kind: 'failing' }]], 0],
    ['the deploy failed', [['deploy', 'failed', { kind: 'failed' }]], 0],
    ['a revert was asked for', [['revert', 'passed']], 0],
    ['the deploy watch timed out', [['deploy', 'failed', { kind: 'timeout' }]], 3],
    ['the deploy could not be read', [['deploy', 'failed', { kind: 'error' }]], 3],
    ['the live check could not run', [['deploy', 'passed'], ['live', 'failed', { kind: 'error' }]], 3],
    ['the watch was stopped', [['deploy', 'failed', { stopped: true }]], 3],
    ['a restart cut the look off', [['live', 'failed', { interrupted: true }], ['live', 'passed']], 3],
    ['the Eyes were skipped', [['deploy', 'passed', { skipped: 'x' }]], 3],
  ])('after the merge, when %s', (_, after, clean) => {
    expect(record([...three('current'), ...three('new', { after })]).run().arms.new.clean).toBe(clean);
  });

  it('judges the first jobs asked for, so a later one changes nothing', () => {
    expect(record([...three('current', { tries: 2 }), ...three('new'), ...three('new', { tries: 2 })]).run().answer).toBe('promote');
  });

  it('waits while a job among the first has not ended, however many later ones have', () => {
    const r = record([...three('current'), { arm: 'new', status: 'running' }, ...three('new')]).run();
    expect(r).toMatchObject({ answer: 'not enough jobs yet', arms: { new: { jobs: 4, ended: 2 } } });
    expect(r).not.toHaveProperty('p');
    expect(r.arms.new).not.toHaveProperty('clean');
  });

  it('a failed or cancelled job is not clean; a try cut off by a restart is not a try', () => {
    expect(record([...three('current', { status: 'failed' }), ...three('new', { interrupted: true })]).run()).toMatchObject({ arms: { current: { clean: 0 }, new: { clean: 3 } } });
  });

  it('leaves out test jobs and other versions, and says how many ran under those', () => {
    const r = record([{ arm: 'new', title: '[synthetic] smoke' }, { arm: 'new', hash: 'h0' }, { arm: 'current', hash: 'h0' }, { arm: 'new' }]).run();
    expect(r).toMatchObject({ otherVersions: 2, arms: { new: { jobs: 1 }, current: { jobs: 0 } } });
    expect(asText(r)).toContain('2 jobs ran under other versions');
  });

  it('a job whose stage also ran under other wording never reads as clean', () => {
    const r = record([{ arm: 'new', then: null }, { arm: 'new', then: 'h2' }, { arm: 'new', then: null, tries: 2 }, { arm: 'new', then: 'h1' }]).run();
    expect(r).toMatchObject({ mixed: 2, arms: { new: { jobs: 2 } } });
  });

  it('says when no gate checked the judged jobs, and does not hold it for that', () => {
    expect(better().run()).toMatchObject({ noGate: true, answer: 'promote' });
    expect(better({ warn: true }).run()).not.toHaveProperty('noGate');
  });

  it('nothing that names the work is in any form of it', () => {
    const r = better({ warn: true }, { checked: true }).run();
    for (const shown of [asText(r), JSON.stringify(r)]) for (const s of ['private title', 'secret-repo', 'model words']) expect(shown).not.toContain(s);
  });
});

// ---------- the command, on jobs that ran through the pipeline ----------

describe('bulig experiment', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  function cli(dbPath: string) {
    const cwd = mkdtempSync(join(tmpdir(), 'bulig-exp-work-'));
    dirs.push(cwd);
    writeFileSync(join(cwd, 'bulig.config.json'), JSON.stringify({ dbPath }));
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l), cwd, home: cwd, env: {} };
    return async (...args: string[]) => {
      out.length = err.length = 0;
      return { code: await runCli(['experiment', ...args], io), out: out.join('\n'), err: err.join('\n') };
    };
  }

  it('says not yet, then promote (the only exit code 0), from the record of real runs', async () => {
    const db = newDb();
    const worker: Sent[] = [];
    const human = fakeHuman();
    // The current wording's first plan has no scope block, so it needs a second try. The new one is right at once.
    const plan = (prompt: string) => (prompt.includes(MARK) || prompt.includes('This is a retry') ? 'PLAN' : raw('no block'));
    const k = boot(db, [fakeWorker({ plan, test: 'VERDICT: PASS', review: 'VERDICT: PASS' }, worker), fakeGithub([]), human.plugin], { experiment: 'try' });
    await k.start();
    await settle(k);
    const run = cli(db);
    const done: Record<Arm, number> = { current: 0, new: 0 };
    const finishOne = async () => {
      const job = await k.jobs.create({ repo: '/repo', title: 'private title', body: 'private words' });
      await settle(k);
      human.grant(job.id, 'plan');
      await settle(k);
      human.grant(job.id, 'merge');
      await settle(k);
      expect((await k.jobs.get(job.id))!.status).toBe('done');
      done[armOf('try', job.id)]++;
    };
    await finishOne();
    const early = await run('try');
    expect(early.code).toBe(1);
    expect(early.out).toContain('not enough jobs yet');
    for (let i = 0; i < 60 && (done.current < 3 || done.new < 3); i++) await finishOne();
    await k.stop();
    const hash = loadExperiment('try').hash;
    const after = await run('try');
    expect(after).toMatchObject({ code: 0, err: '' });
    expect(after.out).toContain(`experiment  try (version ${hash})`);
    expect(after.out).toContain('answer      promote');
    const json = JSON.parse((await run('try', '--json')).out);
    expect(json).toMatchObject({ hash, answer: 'promote', otherVersions: 0, mixed: 0, arms: { current: { clean: 0, costKnown: 3 }, new: { clean: 3, costKnown: 3 } } });
    for (const s of ['private', '/repo']) expect(after.out + JSON.stringify(json)).not.toContain(s);

    // The folder is gone after a promotion.
    const dir = EXPERIMENTS.dir;
    EXPERIMENTS.dir = join(root, 'empty');
    const gone = await run('try');
    EXPERIMENTS.dir = dir;
    expect(gone.code).toBe(2);
    expect(gone.err).toMatch(/no folder for experiment "try".*\d+ jobs on record/);
  }, 120_000);

  it.each([[[]], [['../try']], [['try', 'more']], [['try', '--md']]])('refuses %j', async (args) => {
    expect((await cli(newDb())(...args)).code).toBe(2);
  });
});
