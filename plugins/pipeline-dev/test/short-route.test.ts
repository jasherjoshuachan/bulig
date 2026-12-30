import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { decide } from '../src/decide.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, stageNames, type Script, type Sent, settle } from './harness.ts';

let n = 0;
const st = (name: string, status: Stage['status'] = 'passed', output: unknown = null): Stage => ({ id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output });
const run = { status: 'running' as const };
const planned = (scope?: unknown): Stage[] => [st('worktree', 'passed', { cwd: '/w', branch: 'b' }), st('plan', 'passed', { result: 'p', scope })];
const CRITIQUE = { kind: 'stage', name: 'critique' };
const CARD = { kind: 'approve', which: 'plan' };

describe('decide(): the short route for a small plan', () => {
  it('a plan that names few enough files goes straight to the person', () => {
    expect(decide(run, planned(['src/a.ts', 'test/a.test.ts']), 2, false, 2)).toEqual(CARD);
    expect(decide(run, planned(['src/a.ts', 'test/a.test.ts', 'README.md']), 2, false, 2)).toEqual(CRITIQUE);
  });

  it('is off unless it is set', () => {
    expect(decide(run, planned(['src/a.ts']), 2)).toEqual(CRITIQUE);
    expect(decide(run, planned(['src/a.ts']), 2, false, 0)).toEqual(CRITIQUE);
  });

  it('a glob, a folder, or no scope on record is never small', () => {
    for (const scope of [['src/*.ts'], ['src/**'], ['src/?.ts'], ['src/'], [], undefined, 'src/a.ts', [7]]) expect(decide(run, planned(scope), 2, false, 9), JSON.stringify(scope)).toEqual(CRITIQUE);
  });

  it('a check that already ran or is running still counts, whatever the setting says now', () => {
    expect(decide(run, [...planned(['a.ts']), st('critique', 'running')], 2, false, 5)).toEqual({ kind: 'wait' });
    expect(decide(run, [...planned(['a.ts']), st('critique', 'failed', { error: 'x' })], 2, false, 5)).toEqual({ kind: 'fail', reason: 'critique failed: x' });
  });

  it('nothing is built without the approval, and the test and review stages still run', () => {
    const small = planned(['a.ts']);
    expect(decide(run, [...small, st('approve-plan', 'running')], 2, false, 5)).toEqual({ kind: 'wait' });
    expect(decide(run, [...small, st('approve-plan', 'failed')], 2, false, 5)).toEqual({ kind: 'cancelled' });
    const built = [...small, st('approve-plan'), st('build'), st('sync')];
    expect(decide(run, built, 2, false, 5)).toEqual({ kind: 'stage', name: 'test' });
    expect(decide(run, [...built, st('test'), st('docs')], 2, false, 5)).toEqual({ kind: 'stage', name: 'review' });
  });
});

describe('a job on the short route', () => {
  const rig = (script: Script, config: Parameters<typeof boot>[2]) => {
    const worker: Sent[] = [];
    const human = fakeHuman();
    const k = boot(newDb(), [fakeWorker({ test: 'ok\nVERDICT: PASS', review: 'ok\nVERDICT: PASS', ...script }, worker), fakeGithub([]), human.plugin], config);
    return { k, worker, human };
  };
  const small = 'Change one line.\n\nSCOPE:\n- src/a.ts\n- test/a.test.ts';

  it('skips the plan check, says so on the card, and runs everything else', async () => {
    const r = rig({ plan: small }, { skipCritiqueUpTo: 3 });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Fix a', body: '' });
    await settle(r.k);
    expect(r.worker.map((s) => s.stage)).toEqual(['plan']);
    const card = r.human.requests.at(-1)!.payload as { summary: string; facts: string[]; scope: string[] };
    expect(card.facts.join('\n')).toContain('Not checked by a second session');
    expect(card.summary).toContain('Change one line.');
    expect(card.summary).not.toContain('CRITIQUE');
    expect(card.scope).toEqual(['src/a.ts', 'test/a.test.ts']);
    r.human.grant(job.id, 'plan');
    await settle(r.k);
    expect(r.worker.map((s) => s.stage)).toEqual(['plan', 'build', 'test', 'docs', 'review']);
    expect(r.worker[1]!.prompt).toContain('(no notes: this small plan went to the person without a separate check)');
    expect((await stageNames(r.k, job.id)).at(-1)).toBe('approve-merge:running');
  });

  it('a bigger plan is checked as before, and its card says nothing about a skipped check', async () => {
    const r = rig({ plan: small, critique: 'Looks right.' }, { skipCritiqueUpTo: 1 });
    await r.k.start();
    await r.k.jobs.create({ repo: '/repo', title: 'Fix a', body: '' });
    await settle(r.k);
    expect(r.worker.map((s) => s.stage)).toEqual(['plan', 'critique']);
    const card = r.human.requests.at(-1)!.payload as { summary: string; facts: string[] };
    expect(card.facts).toEqual([]);
    expect(card.summary).toContain('CRITIQUE\nLooks right.');
  });

  it('a bad setting stops the start', async () => {
    for (const bad of [-1, 1.5, '3']) await expect((async () => rig({}, { skipCritiqueUpTo: bad as number }).k.start())(), String(bad)).rejects.toThrow('skipCritiqueUpTo must be a whole number');
  });
});
