import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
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

  it('only the approval right after the request counts, and only a failed test stage can ask', () => {
    expect(approvedScope([...base(), asking(), st('build'), st('sync'), st('test'), st('approve-plan')])).toEqual(['src/a.ts']);
    expect(approvedScope([...base(), st('review', 'failed', { extraScope: ['x.ts'] }), st('approve-plan')])).toEqual(['src/a.ts']);
    expect(approvedScope([...base(), st('test', 'passed', { extraScope: ['x.ts'] }), st('approve-plan')])).toEqual(['src/a.ts']);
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

  it('a test stage that passes, or gives no usable verdict, asks for nothing', async () => {
    const r = await start({ test: ['SCOPE:\nx.ts\n\nVERDICT: PASS'] });
    expect((r.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('merge');
    const none = await start({ test: ['SCOPE:\nx.ts', PASS] });
    expect((none.human.requests.at(-1)!.payload as { kind: string }).kind).toBe('merge');
    expect(none.scopes().every((s) => s.length === 1)).toBe(true);
  });
});
