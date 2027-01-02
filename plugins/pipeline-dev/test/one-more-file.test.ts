import { describe, expect, it } from 'vitest';
import { SqliteStore } from '@bulig/core';
import { definePlugin, type Plugin, type Stage } from '@bulig/plugin-sdk';
import { approvedScope, decide } from '../src/decide.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, openApproval, type Script, type Sent, settle } from './harness.ts';

let n = 0;
const st = (name: string, status: Stage['status'] = 'passed', output: unknown = null): Stage => ({ id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output });
const run = { status: 'running' as const };
const PLAN = 'Change it.\n\nSCOPE:\n- src/a.ts';
const ASK = 'The old test expects two.\n\nSCOPE:\ntest/old.test.ts\n\nVERDICT: FAIL';
const PASS = 'ok\nVERDICT: PASS';
const base = (): Stage[] => [st('worktree', 'passed', { cwd: '/w', branch: 'b' }), st('plan', 'passed', { result: 'p', scope: ['src/a.ts'] }), st('critique'), st('approve-plan')];
const asking = () => st('test', 'failed', { verdict: 'FAIL', result: 'why', extraScope: ['test/old.test.ts'] });

describe('decide() and approvedScope(): one more file (ADR 0026)', () => {
  it('asks once, waits, and then builds with the file named', () => {
    const at = [...base(), st('build'), st('sync'), asking()];
    expect(decide(run, at, 4)).toEqual({ kind: 'approve', which: 'plan', extra: ['test/old.test.ts'] });
    expect(approvedScope(at)).toEqual(['src/a.ts']);
    expect(decide(run, [...at, st('approve-plan', 'running')], 4)).toEqual({ kind: 'wait' });
    expect(approvedScope([...at, st('approve-plan', 'running')])).toEqual(['src/a.ts']);
    expect(decide(run, [...at, st('approve-plan', 'failed')], 4)).toEqual({ kind: 'cancelled' });
    expect(approvedScope([...at, st('approve-plan', 'failed')])).toEqual(['src/a.ts']);
    const yes = [...at, st('approve-plan')];
    expect(approvedScope(yes)).toEqual(['src/a.ts', 'test/old.test.ts']);
    expect(decide(run, yes, 4)).toMatchObject({ kind: 'stage', name: 'build', feedback: expect.stringContaining('- test/old.test.ts') });
  });

  it('a second request in one job is not asked, and gives nothing', () => {
    const at = [...base(), st('build'), st('sync'), asking(), st('approve-plan'), st('build'), st('sync'), st('test', 'failed', { verdict: 'FAIL', result: 'more', extraScope: ['x.ts'] })];
    expect(decide(run, at, 4)).toMatchObject({ kind: 'stage', name: 'build' });
    expect(approvedScope(at)).toEqual(['src/a.ts', 'test/old.test.ts']);
  });

  it('a question cut off by a restart is asked again, and counts as no answer', () => {
    const at = [...base(), st('build'), st('sync'), asking(), st('approve-plan', 'failed', { interrupted: true })];
    expect(decide(run, at, 4)).toEqual({ kind: 'approve', which: 'plan', extra: ['test/old.test.ts'] });
    expect(approvedScope(at)).toEqual(['src/a.ts']);
  });

  it('does not ask when no build is left', () => {
    expect(decide(run, [...base(), st('build'), st('sync'), asking()], 1)).toEqual({ kind: 'fail', reason: 'test still failing after 1 build attempts' });
  });

  it('only the approval right after the request counts, and only a test stage can ask', () => {
    expect(approvedScope([...base(), asking(), st('build'), st('sync'), st('test'), st('approve-plan')])).toEqual(['src/a.ts']);
    expect(approvedScope([...base(), st('review', 'failed', { extraScope: ['x.ts'] }), st('approve-plan')])).toEqual(['src/a.ts']);
    expect(approvedScope([...base(), st('test', 'passed', { extraScope: ['README.md'] }), st('test'), st('approve-plan')])).toEqual(['src/a.ts']);
  });

  it('a test stage that passed can ask too, and a yes goes on to the docs stage with no new build', () => {
    const at = [...base(), st('build'), st('sync'), st('test', 'passed', { verdict: 'PASS', result: 'why', extraScope: ['README.md'] })];
    // The docs stage uses the answer, so it is asked with no build left as well.
    for (const max of [1, 4]) expect(decide(run, at, max)).toEqual({ kind: 'approve', which: 'plan', extra: ['README.md'] });
    expect(approvedScope(at)).toEqual(['src/a.ts']);
    expect(decide(run, [...at, st('approve-plan', 'running')], 4)).toEqual({ kind: 'wait' });
    expect(decide(run, [...at, st('approve-plan', 'failed', { interrupted: true })], 4)).toMatchObject({ kind: 'approve', extra: ['README.md'] });
    expect(decide(run, [...at, st('approve-plan', 'failed')], 4)).toEqual({ kind: 'cancelled' });
    const yes = [...at, st('approve-plan')];
    expect(approvedScope(yes)).toEqual(['src/a.ts', 'README.md']);
    expect(decide(run, yes, 4)).toEqual({ kind: 'stage', name: 'docs' });
  });

  it('a test stage that passed after the one question was used is not asked again: the job goes on, and gets nothing', () => {
    const at = [...base(), st('build'), st('sync'), asking(), st('approve-plan'), st('build'), st('sync'), st('test', 'passed', { verdict: 'PASS', extraScope: ['README.md'] })];
    expect(decide(run, at, 4)).toEqual({ kind: 'stage', name: 'docs' });
    expect(approvedScope(at)).toEqual(['src/a.ts', 'test/old.test.ts']);
  });
});

describe('a job that needs one more file', () => {
  const start = async (script: Script) => {
    const worker: Sent[] = [];
    const human = fakeHuman();
    const github: { type: string; payload: unknown }[] = [];
    const k = boot(newDb(), [fakeWorker({ plan: PLAN, review: PASS, ...script }, worker), fakeGithub(github), human.plugin], { maxBuildAttempts: 3 });
    await k.start();
    const job = await k.jobs.create({ repo: '/repo', title: 'Fix a', body: '' });
    await settle(k);
    human.grant(job.id, 'plan');
    await settle(k);
    const scopes = () => github.filter((g) => g.type === 'commit.requested').map((g) => (g.payload as { scope: string[] }).scope);
    return { k, job, worker, human, github, scopes };
  };

  it('stops for the person, then goes on with the longer list everywhere', async () => {
    const r = await start({ test: [ASK, PASS] });
    expect((await r.k.jobs.get(r.job.id))?.status).toBe('awaiting_approval');
    const card = r.human.requests.at(-1)!.payload as { kind: string; summary: string; scope: string[]; facts: string[] };
    expect(card).toMatchObject({ kind: 'plan', scope: ['src/a.ts', 'test/old.test.ts'] });
    expect(card.facts.slice(0, 2)).toEqual([expect.stringContaining('one more file:'), 'New file: test/old.test.ts']);
    expect(card.summary).toContain('The old test expects two.');
    expect(r.scopes().every((s) => !s.includes('test/old.test.ts'))).toBe(true);
    const before = r.scopes().length;
    r.human.grant(r.job.id, 'plan');
    await settle(r.k);
    const build = r.worker.filter((s) => s.stage === 'build').at(-1)!;
    expect(build.prompt).toContain('The person approved these extra files');
    expect(r.scopes().slice(before).length).toBeGreaterThan(0);
    expect(r.scopes().slice(before).every((s) => s.includes('test/old.test.ts'))).toBe(true);
    expect((r.github.find((g) => g.type === 'pr.requested')!.payload as { body: string }).body).toContain('- test/old.test.ts');
    expect((r.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('merge');
  });

  it('names every new file on a line of its own, so a long list is not cut before the last one', async () => {
    const files = [...Array.from({ length: 4 }, (_, i) => `packages/checkout/test/integration/${'long-name-'.repeat(12)}${i}.test.ts`), '.github/workflows/deploy.yml'];
    const r = await start({ test: [`Needs them.\n\nSCOPE:\n${files.join('\n')}\n\nVERDICT: FAIL`, PASS] });
    const { facts } = r.human.requests.at(-1)!.payload as { facts: string[] };
    for (const f of files) expect(facts).toContain(`New file: ${f}`);
    // Both channels cut a fact at 300 characters and show the first 20.
    expect(facts.every((f) => f.length <= 300)).toBe(true);
    expect(facts.length).toBeLessThanOrEqual(20);
  });

  it('does not ask for files that would make the list longer than a commit accepts', async () => {
    const plan = (n: number) => `Change it.\n\nSCOPE:\n${Array.from({ length: n }, (_, i) => `- src/${i}.ts`).join('\n')}`;
    const full = await start({ plan: plan(100), test: [ASK, PASS] });
    expect((full.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('merge');
    const room = await start({ plan: plan(99), test: [ASK, PASS] });
    expect((room.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('plan');
  });

  it('a no ends the job and commits nothing more', async () => {
    const r = await start({ test: [ASK, PASS] });
    const before = r.scopes().length;
    r.human.deny(r.job.id, await openApproval(r.k, r.job.id));
    await settle(r.k);
    expect((await r.k.jobs.get(r.job.id))?.status).toBe('cancelled');
    expect(r.scopes()).toHaveLength(before);
  });

  it('anything but a few exact, uncovered paths is a plain fail', async () => {
    const six = Array.from({ length: 6 }, (_, i) => `t/${i}.ts`).join('\n');
    for (const block of ['test/**', 'test/*.ts', 'src/a.ts', '../x.ts', '.git/config', '- a b.ts', '- a,b.ts', '- test/', six]) {
      const r = await start({ test: [`Needs it.\n\nSCOPE:\n${block}\n\nVERDICT: FAIL`, PASS] });
      expect(r.worker.map((s) => s.stage), block).toEqual(['plan', 'critique', 'build', 'test', 'build', 'test', 'docs', 'review']);
      expect(r.scopes().every((s) => s.length === 1), block).toBe(true);
    }
  });

  it('asks for an old test and a README line together, and one rebuild may change both (job e97a11eb, 1 Jan 2027)', async () => {
    const r = await start({ test: ['The old test expects two, and README.md says so.\n\nSCOPE:\ntest/old.test.ts\nREADME.md\n\nVERDICT: FAIL', PASS] });
    expect((r.human.requests.at(-1)!.payload as { facts: string[] }).facts.slice(0, 3)).toEqual([expect.stringContaining('2 more files:'), 'New file: test/old.test.ts', 'New file: README.md']);
    r.human.grant(r.job.id, 'plan');
    await settle(r.k);
    expect(r.worker.map((s) => s.stage)).toEqual(['plan', 'critique', 'build', 'test', 'build', 'test', 'docs', 'review']);
    expect(r.scopes().at(-1)).toEqual(['src/a.ts', 'test/old.test.ts', 'README.md']);
  });

  it('a test stage that passes but names a stale doc stops for the person, and then the docs stage may change it, with no rebuild', async () => {
    const r = await start({ test: ['README.md still says two.\n\nSCOPE:\nREADME.md\n\nVERDICT: PASS'] });
    expect((await r.k.jobs.get(r.job.id))?.status).toBe('awaiting_approval');
    const card = r.human.requests.at(-1)!.payload as { kind: string; summary: string; scope: string[]; facts: string[] };
    expect(card).toMatchObject({ kind: 'plan', scope: ['src/a.ts', 'README.md'] });
    expect(card.facts.slice(0, 2)).toEqual([expect.stringMatching(/The tests passed.*one more file/), 'New file: README.md']);
    expect(card.summary).toContain('README.md still says two.');
    expect(r.worker.at(-1)!.stage).toBe('test');
    expect(r.scopes().every((s) => !s.includes('README.md'))).toBe(true);
    const before = r.scopes().length;
    r.human.grant(r.job.id, 'plan');
    await settle(r.k);
    expect(r.worker.map((s) => s.stage)).toEqual(['plan', 'critique', 'build', 'test', 'docs', 'review']);
    expect(r.worker.find((s) => s.stage === 'docs')!.prompt).toContain('- README.md');
    expect(r.scopes().slice(before)).toEqual([['src/a.ts', 'README.md']]);
    expect((r.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('merge');
  });

  it('a no to a stale doc ends the job and commits nothing more', async () => {
    const r = await start({ test: ['SCOPE:\nREADME.md\n\nVERDICT: PASS'] });
    const before = r.scopes().length;
    r.human.deny(r.job.id, await openApproval(r.k, r.job.id));
    await settle(r.k);
    expect((await r.k.jobs.get(r.job.id))?.status).toBe('cancelled');
    expect(r.scopes()).toHaveLength(before);
  });

  it('a test stage that passes with a glob, a covered file or too many files asks for nothing, and so does one with no usable verdict', async () => {
    for (const block of ['docs/**', 'src/a.ts', Array.from({ length: 6 }, (_, i) => `docs/${i}.md`).join('\n')]) {
      const r = await start({ test: [`SCOPE:\n${block}\n\nVERDICT: PASS`] });
      expect((r.human.requests.at(-1)!.payload as { kind: string }).kind, block).toBe('merge');
      expect(r.scopes().every((s) => s.length === 1), block).toBe(true);
    }
    const none = await start({ test: ['SCOPE:\nx.ts', PASS] });
    expect((none.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('merge');
    expect(none.scopes().every((s) => s.length === 1)).toBe(true);
  });
});

/** What a gate adds to a stage's result. */
interface Found { evidenceSummary?: string; evidenceLines?: string[]; unverified?: string[]; promises?: string[] }

/** Stands in for the gates: passes each result on, with what the test says it found for the Nth run of that stage (the last entry repeats). */
function fakeGate(found: Record<string, Found[]>): Plugin {
  const runs: Record<string, number> = {};
  return definePlugin({
    manifest: { name: 'fake-gate', version: '0.1.0', sdk: '1', description: 'test gate', subscribes: ['stage.completed'], emits: ['stage.checked'] },
    register(ctx) {
      ctx.on('stage.completed', (e) => {
        const p = e.payload as { stage: string };
        const run = (runs[p.stage] = (runs[p.stage] ?? 0) + 1);
        const list = found[p.stage] ?? [];
        ctx.emit('stage.checked', { ...p, ...list[Math.min(run, list.length) - 1] }, e.jobId);
      });
    },
  });
}

describe('the card that asks for more files shows what the gates found', () => {
  type Card = { kind: string; summary: string; scope: string[]; facts: string[]; safe: { ok: boolean; text: string }[] };
  const WHY = 'WHY MORE FILES (from the test stage)\n';
  const claim = (what: string) => `Unverified: no record of ${what}`;
  const ran = (...unverified: string[]): Found => ({ evidenceSummary: '3 tool calls', evidenceLines: [], unverified });

  const rig = (db: string, found: Record<string, Found[]>, script: Script = {}) => {
    const human = fakeHuman();
    const k = boot(db, [fakeWorker({ plan: PLAN, review: PASS, test: [ASK, PASS], ...script }, []), fakeGate(found), fakeGithub([]), human.plugin], { maxBuildAttempts: 3, stageResultEvent: 'stage.checked' });
    return { k, human, card: () => human.requests.at(-1)!.payload as Card };
  };
  /** Run a job up to the second card. */
  const second = async (found: Record<string, Found[]>, script: Script = {}) => {
    const db = newDb();
    const r = rig(db, found, script);
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Fix a', body: '' });
    await settle(r.k);
    r.human.grant(job.id, 'plan');
    await settle(r.k);
    const card = r.card();
    expect(r.human.requests).toHaveLength(2);
    expect(card.kind).toBe('plan');
    expect(card.summary).toContain(WHY);
    return { ...r, db, job, card };
  };

  it('a test stage with an unverified claim shows it, above the reason, and not among the facts', async () => {
    const { card } = await second({ test: [ran(claim('a test run'))] });
    expect(card.summary).toMatch(/^EVIDENCE /);
    expect(card.summary).toContain(`test: 3 tool calls\n  ${claim('a test run')}\n\n${WHY}The old test expects two.`);
    expect(card.facts.join('\n')).not.toContain('Unverified');
    expect(card.safe).toContainEqual({ ok: false, text: 'The AI said a thing Bulig could not confirm (that it ran the tests). Details shows it' });
    expect(card.facts).toContain('New file: test/old.test.ts');
    expect(card.scope).toEqual(['src/a.ts', 'test/old.test.ts']);
  });

  it('a test stage that passed and names a stale doc shows it too', async () => {
    const { card } = await second({ test: [ran(claim('a test run'))] }, { test: 'README.md is stale.\n\nSCOPE:\nREADME.md\n\nVERDICT: PASS' });
    expect(card.summary).toContain(`  ${claim('a test run')}\n\n${WHY}README.md is stale.`);
    expect(card.scope).toEqual(['src/a.ts', 'README.md']);
  });

  it('shows build before test, then promises, then the reason, and nothing from the plan or the critique', async () => {
    const both = (name: string): Found[] => [{ ...ran(claim(`the ${name} work`)), promises: [`${name} later`] }];
    const { card } = await second({ plan: both('plan'), critique: both('critique'), build: both('build'), test: both('test') });
    const order = ['EVIDENCE ', 'build: 3 tool calls', claim('the build work'), 'test: 3 tool calls', claim('the test work'), 'PROMISES ', 'build: build later', 'test: test later', WHY];
    const at = order.map((x) => card.summary.indexOf(x));
    expect(at[0]).toBe(0);
    expect(at).toEqual([...at].sort((a, b) => a - b));
    expect(card.summary).not.toMatch(/critique|plan later|the plan work/);
  });

  it('shows a claim only the build made, and the tool counts alone when nothing was unverified', async () => {
    const { card } = await second({ build: [ran(claim('a build'))], test: [ran()] });
    expect(card.summary).toContain(`build: 3 tool calls\n  ${claim('a build')}\ntest: 3 tool calls\n\n${WHY}`);
    const clean = await second({ build: [ran()], test: [ran()] });
    expect(clean.card.summary).toContain(`build: 3 tool calls\ntest: 3 tool calls\n\n${WHY}`);
    expect(clean.card.summary).not.toContain('Unverified');
  });

  it('shows promises when there is no evidence, and no empty heading when no gate found anything', async () => {
    const { card } = await second({ test: [{ promises: ['I will check later'] }] });
    expect(card.summary).toMatch(/^PROMISES /);
    expect(card.summary).toContain(`test: I will check later\n\n${WHY}`);
    expect((await second({})).card.summary).toBe(`${WHY}${ASK}`);
  });

  it('cuts the end of a very long reply, never the evidence, and marks evidence that is itself cut', async () => {
    const long = await second({ test: [ran(claim('a test run'))] }, { test: [`${'long reply '.repeat(600)}\n\n${ASK}`, PASS] });
    expect(long.card.summary).toContain(claim('a test run'));
    expect(long.card.summary).toMatch(/\[cut: \d+ more characters\]$/);
    const many = await second({ build: [ran(...Array.from({ length: 8 }, (_, i) => claim(`${i} ${'x'.repeat(250)}`)))] });
    expect(many.card.summary).toMatch(/\[cut: \d+ more characters\]\n\nWHY MORE FILES/);
    expect(many.card.summary).toContain('The old test expects two.');
  });

  it('shows only the latest build and test', async () => {
    const { card } = await second({ build: [ran(claim('an old build')), ran()], test: [ran(claim('an old test')), ran()] }, { test: ['broken\nVERDICT: FAIL', ASK, PASS] });
    expect(card.summary).toContain('test: 3 tool calls');
    expect(card.summary).not.toContain('Unverified');
  });

  it('shows the same when a restart asks the question again', async () => {
    const first = await second({ build: [ran(claim('a build'))], test: [{ ...ran(claim('a test run')), promises: ['test later'] }] });
    await first.k.stop();
    // As a crash between the question and the note that it was sent would leave the record.
    const store = new SqliteStore(first.db);
    await store.setState('pipeline-dev', `asked:${first.job.id}`, 'some-earlier-stage');
    await store.close();
    const again = rig(first.db, {});
    await again.k.start();
    await settle(again.k);
    expect(again.human.requests).toHaveLength(1);
    expect(again.card().summary).toBe(first.card.summary);
    expect(again.card().facts).toEqual(first.card.facts);
  });
});
