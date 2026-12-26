import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { AT_NOTE, DATA_RULE, renderPrompt } from '../src/index.ts';
import { EXPERIMENTS, armOf, loadExperiment, type Arm } from '../src/experiments.ts';
import { templateOf } from '../src/prompts.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, settle, type Sent } from './harness.ts';

const MARK = 'VARIANT WORDING.';
const variant = (stage: string) => `${templateOf(stage)}\n${MARK}`;

const root = mkdtempSync(join(tmpdir(), 'bulig-exp-'));
const shipped = EXPERIMENTS.dir;
beforeAll(() => void (EXPERIMENTS.dir = root));
afterAll(() => {
  EXPERIMENTS.dir = shipped;
  rmSync(root, { recursive: true, force: true });
});
afterEach(() => rmSync(join(root, 'try'), { recursive: true, force: true }));

function write(stage = 'plan', { spec, prompt, name = 'try' }: { spec?: unknown; prompt?: string; name?: string } = {}) {
  mkdirSync(join(root, name), { recursive: true });
  const json = spec ?? { stage, jobsPerArm: 3, why: 'a shorter plan' };
  writeFileSync(join(root, name, 'experiment.json'), typeof json === 'string' ? json : JSON.stringify(json));
  writeFileSync(join(root, name, 'prompt.md'), prompt ?? variant(stage));
}

describe('the experiments this repository ships', () => {
  // CI loads every one, since nothing else reads them until a config names one. It passes when there are none.
  it('all load', () => {
    const names = existsSync(shipped) ? readdirSync(shipped, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : [];
    EXPERIMENTS.dir = shipped;
    try {
      for (const name of names) expect(() => loadExperiment(name), name).not.toThrow();
    } finally {
      EXPERIMENTS.dir = root;
    }
  });
});

describe('loading an experiment', () => {
  it.each(['plan', 'build', 'docs'])('reads a good one for %s', (stage) => {
    write(stage);
    const e = loadExperiment('try');
    expect(e).toMatchObject({ name: 'try', stage, jobsPerArm: 3 });
    expect(e.prompts).toEqual({ current: templateOf(stage), new: variant(stage) });
    expect(e.hash).toMatch(/^[0-9a-f]{12}$/);
  });

  it('a change to the wording or the size is a new version', () => {
    write();
    const first = loadExperiment('try').hash;
    expect(loadExperiment('try').hash).toBe(first);
    write('plan', { prompt: `${variant('plan')}\nMore.` });
    const second = loadExperiment('try').hash;
    write('plan', { spec: { stage: 'plan', jobsPerArm: 4, why: 'x' }, prompt: `${variant('plan')}\nMore.` });
    expect(new Set([first, second, loadExperiment('try').hash]).size).toBe(3);
  });

  it.each(['../try', 'a/b', 'Try', 'try_1', '-try', 'try-', '', '.', 7, undefined, 'x'.repeat(65)])('refuses the name %j', (name) => {
    expect(() => loadExperiment(name)).toThrow(/name must be lower case words/);
  });

  it.each<[string, Parameters<typeof write>[1], RegExp]>([
    ['not JSON', { spec: '{' }, /not JSON/],
    ['not an object', { spec: [1] }, /must be an object/],
    ['an unknown key', { spec: { stage: 'plan', jobsPerArm: 3, why: 'x', prompt: 'y' } }, /does not know: prompt/],
    ['a judge stage', { spec: { stage: 'review', jobsPerArm: 3, why: 'x' } }, /must be one of plan, build, docs/],
    ['no size', { spec: { stage: 'plan', why: 'x' } }, /jobsPerArm/],
    ['a size that could never promote', { spec: { stage: 'plan', jobsPerArm: 2, why: 'x' } }, /from 3 to 500/],
    ['the data rule far down', { prompt: `a\nb\nc\nd\n${templateOf('plan')}` }, /data rule/],
    ['the data rule after other text', { prompt: templateOf('plan').replace('{{dataRule}}', 'Note: {{dataRule}}') }, /data rule/],
    ['a data slot after other text', { prompt: templateOf('plan').replace('{{issue}}', 'Here: {{issue}}') }, /\{\{issue\}\} must be on a line of its own/],
    ['a plan wording without the SCOPE rule', { prompt: templateOf('plan').replace('one path or glob per line', 'some paths') }, /shared rule for the SCOPE block/],
    ['a plan wording without the SCOPE example', { prompt: templateOf('plan').replace('- src/lib/*.ts', '') }, /SCOPE example/],
    ['a size too large', { spec: { stage: 'plan', jobsPerArm: 501, why: 'x' } }, /jobsPerArm/],
    ['two lines of why', { spec: { stage: 'plan', jobsPerArm: 3, why: 'a\nb' } }, /one line/],
    ['a slot missing', { prompt: templateOf('plan').replace('{{dataRule}}', '') }, /same \{\{slots\}\}/],
    ['a slot more', { prompt: `${templateOf('plan')}\n{{scope}}` }, /same \{\{slots\}\}/],
  ])('refuses %s', (_, files, why) => {
    write('plan', files);
    expect(() => loadExperiment('try')).toThrow(why);
  });

  it('says so when there is no such folder', () => expect(() => loadExperiment('nothing-here')).toThrow(/no folder/));

  it('the other wording keeps every fence, the data rule and the at sign step', () => {
    const out = renderPrompt('plan', { title: 'mail @someone', issue: 'the details' }, variant('plan'));
    expect(out).toContain(MARK);
    expect(out).toContain(DATA_RULE);
    expect(out).toMatch(/<<< DATA START: task details [^\n]*\nthe details\n<<< DATA END/);
    expect(out).not.toContain('@');
    expect(out.endsWith(AT_NOTE)).toBe(true);
  });
});

describe('a job under an experiment', () => {
  const rig = (config: Record<string, unknown>, db = newDb(), script = {}) => {
    const worker: Sent[] = [];
    const human = fakeHuman();
    const k = boot(db, [fakeWorker({ test: 'VERDICT: PASS', review: 'VERDICT: PASS', ...script }, worker), fakeGithub([]), human.plugin], config);
    return { k, worker, human, db };
  };
  const requests = async (k: ReturnType<typeof rig>['k'], jobId: string) =>
    (await k.history(jobId)).filter((e) => e.type === 'stage.requested').map((e) => e.payload as { stage: string; prompt: string; experiment?: { name: string; arm: Arm; hash: string } });
  const start = async (r: ReturnType<typeof rig>) => {
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Add a thing', body: 'details' });
    await settle(r.k);
    return job;
  };

  it.each(['plan', 'build', 'docs'])('each arm gets its wording for %s, marked on the request, and no other stage is marked', async (stage) => {
    write(stage);
    const { hash } = loadExperiment('try');
    const r = rig({ experiment: 'try' });
    await r.k.start();
    await settle(r.k);
    const seen = new Set<Arm>();
    // Job ids are random: go on until both arms have had one (forty in a row on one side does not happen).
    for (let i = 0; i < 40 && seen.size < 2; i++) {
      const job = await start(r);
      const arm = armOf('try', job.id);
      if (seen.has(arm)) continue;
      seen.add(arm);
      r.human.grant(job.id, 'plan');
      await settle(r.k);
      for (const p of await requests(r.k, job.id)) {
        expect(p.experiment).toEqual(p.stage === stage ? { name: 'try', arm, hash } : undefined);
        expect(p.prompt.includes(MARK)).toBe(p.stage === stage && arm === 'new');
      }
      expect((await requests(r.k, job.id)).map((p) => p.stage)).toContain(stage);
    }
    expect(seen.size).toBe(2);
  });

  it('a retry and a stage run again after a restart keep the arm', async () => {
    write();
    const db = newDb();
    const first = rig({ experiment: 'try' }, db, { plan: 'hang' });
    await first.k.start();
    await settle(first.k);
    const job = await start(first);
    await first.k.stop();
    // The plan now comes back without a scope block once, so it is asked for twice more: the resume and the retry.
    const second = rig({ experiment: 'try' }, db, { plan: ['no block\u0000raw', 'plan'] });
    await second.k.start();
    await settle(second.k);
    const plans = (await requests(second.k, job.id)).filter((p) => p.stage === 'plan');
    expect(plans).toHaveLength(3);
    expect(new Set(plans.map((p) => JSON.stringify(p.experiment))).size).toBe(1);
    expect(plans[0]!.experiment).toMatchObject({ name: 'try', arm: armOf('try', job.id) });
    expect(new Set(plans.map((p) => p.prompt.includes(MARK))).size).toBe(1);
  });

  it('with no experiment in the config the request is as it was', async () => {
    const r = rig({});
    await r.k.start();
    await settle(r.k);
    const job = await start(r);
    for (const p of await requests(r.k, job.id)) expect(p).not.toHaveProperty('experiment');
  });

  it('a config that names a bad experiment stops the start, in words', async () => {
    write('plan', { spec: { stage: 'critique', jobsPerArm: 3, why: 'x' } });
    await expect(rig({ experiment: 'try' }).k.start()).rejects.toThrow(/experiment "try": "stage" must be one of plan, build, docs/);
  });
});
