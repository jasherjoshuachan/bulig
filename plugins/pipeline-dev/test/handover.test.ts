import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { decide } from '../src/decide.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, stageNames, type GithubBehaviour, type Script, type Sent, settle } from './harness.ts';

const PASS = 'ok\nVERDICT: PASS';
const FAIL = (why: string) => `${why}\nVERDICT: FAIL`;

async function runJob(script: Script, gh: GithubBehaviour = {}, config: Parameters<typeof boot>[2] = { handOverUnfinished: true }) {
  const github: { type: string; payload: unknown }[] = [];
  const worker: Sent[] = [];
  const human = fakeHuman();
  const k = boot(newDb(), [fakeWorker({ test: PASS, review: PASS, ...script }, worker), fakeGithub(github, gh), human.plugin], config);
  await k.start();
  const job = await k.jobs.create({ repo: '/repo', title: 'Add multiply', body: 'Add src/multiply.js' });
  await settle(k);
  human.grant(job.id, 'plan');
  await settle(k);
  const failed = (await k.history(job.id)).filter((e) => e.type === 'pipeline.failed').map((e) => e.payload as { reason: string; unfinished?: string; facts?: string[]; outOfScope?: string[] });
  const sent = github.filter((g) => g.type === 'pr.requested').map((g) => g.payload as { title: string; body: string; expectSha: string; draft?: boolean });
  return { k, job, github, human, worker, failed, sent, status: (await k.jobs.get(job.id))!.status, stages: await stageNames(k, job.id) };
}

describe('a job that runs out of build attempts hands its work over, marked not ready (ADR 0023)', () => {
  it('after a failed review: one draft PR of the commit the reviewer judged, with what is wrong, and the job still fails', async () => {
    const r = await runJob({ review: FAIL('multiply ignores negative numbers') });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ title: '[not ready] Add multiply', draft: true, expectSha: 'c0ffee6' }); // two rounds of build, test, docs
    expect(r.sent[0]!.body).toMatch(/^> \*\*Not ready to merge\.\*\* Bulig stopped: review still failing after 2 build attempts\./);
    expect(r.sent[0]!.body).toContain('multiply ignores negative numbers');
    expect(r.failed).toEqual([{ reason: 'review still failing after 2 build attempts', unfinished: 'https://example.test/pull/1' }]);
    expect(r.status).toBe('failed');
    expect(r.stages.at(-1)).toBe('handover:passed');
  });

  it('after failed tests too, with the commit the test stage made', async () => {
    const r = await runJob({ test: FAIL('2 tests fail') });
    expect(r.sent).toHaveLength(1);
    expect(r.sent[0]).toMatchObject({ draft: true, expectSha: 'c0ffee4' });
    expect(r.sent[0]!.body).toContain('2 tests fail');
    expect(r.failed[0]).toMatchObject({ reason: 'test still failing after 2 build attempts', unfinished: 'https://example.test/pull/1' });
  });

  it('nothing asks for a merge, and the worktree goes away after the hand-over, not before', async () => {
    const r = await runJob({ review: FAIL('no') });
    const order = r.github.map((g) => g.type);
    expect(order).not.toContain('merge.requested');
    expect(order).not.toContain('checks.requested');
    expect(r.human.requests.map((q) => (q.payload as { kind: string }).kind)).toEqual(['plan']);
    expect(order.indexOf('worktree.cleanup.requested')).toBeGreaterThan(order.indexOf('pr.requested'));
    r.human.grant(r.job.id, 'merge');
    await settle(r.k);
    expect(r.github.map((g) => g.type)).not.toContain('merge.requested');
  });

  it('a hand-over that fails leaves the job failed for its own reason, and names no PR', async () => {
    const r = await runJob({ review: FAIL('no') }, { failPr: 'no route to host' });
    expect(r.sent).toHaveLength(1);
    expect(r.failed).toEqual([{ reason: 'review still failing after 2 build attempts' }]);
    expect(r.status).toBe('failed');
  });

  it('is off unless it is set', async () => {
    const r = await runJob({ review: FAIL('no') }, {}, {});
    expect(r.sent).toEqual([]);
    expect(r.failed).toEqual([{ reason: 'review still failing after 2 build attempts' }]);
  });

  it('a job that recovers opens its normal PR only', async () => {
    const r = await runJob({ review: [FAIL('no'), PASS] });
    expect(r.sent.map((s) => [s.title, s.draft])).toEqual([['Add multiply', undefined]]);
  });

  it('files outside the scope are never handed over', async () => {
    const r = await runJob({}, { outOfScope: [['junk'], ['junk']] });
    expect(r.sent).toEqual([]);
    expect(r.failed[0]!.reason).toContain('outside the approved scope');
  });

  it('scopeMode warn: files committed outside the scope go out listed, in the PR and in the failure', async () => {
    const r = await runJob({ review: FAIL('no') }, { warnOutOfScope: [['junk.log']] }, { handOverUnfinished: true, scopeMode: 'warn' });
    expect(r.sent[0]!.body).toMatch(/## Files outside the approved scope\n\nscopeMode is "warn"[^\n]*\n\n- junk\.log/);
    expect(r.failed[0]).toMatchObject({ unfinished: 'https://example.test/pull/1', outOfScope: ['junk.log'] });
  });

  it('credential-shaped text the screens flagged is named with the failure, since no card follows', async () => {
    const flag = { refused: false, flagged: true, kinds: ['jwt'], fields: ['pr.body'] };
    const r = await runJob({ review: FAIL('no') }, { prScreen: flag });
    expect(r.failed[0]!.facts!.join('\n')).toMatch(/^SCREEN \(credential-shaped text.*it is on GitHub now, so look at it\)\nhandover: .*jwt/);
    const none = await runJob({ review: FAIL('no') }, { prScreen: flag }, {});
    expect(none.failed[0]).toEqual({ reason: 'review still failing after 2 build attempts' });
  });

  it('decide(): waits while it runs, runs again after a restart cut it off, and sends nothing when a PR is already open', () => {
    let n = 0;
    const st = (name: string, status: Stage['status'] = 'passed', output: unknown = null): Stage => ({ id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output });
    const run = { status: 'running' as const };
    const base = [st('worktree', 'passed', { cwd: '/w', branch: 'b' }), st('plan', 'passed', { scope: ['a.ts'] }), st('critique'), st('approve-plan'), st('build'), st('sync'), st('test', 'failed', { verdict: 'FAIL', result: 'x' })];
    expect(decide(run, base, 1, true)).toEqual({ kind: 'handover', from: 'test', reason: 'test still failing after 1 build attempts' });
    expect(decide(run, [...base, st('handover', 'running')], 1, true)).toEqual({ kind: 'wait' });
    expect(decide(run, [...base, st('handover', 'failed', { interrupted: true })], 1, true)).toMatchObject({ kind: 'handover' });
    const withPr = [...base.slice(0, 5), st('pr', 'passed', { number: 1 }), ...base.slice(4)];
    expect(decide(run, withPr, 2, true)).toEqual({ kind: 'fail', reason: 'test still failing after 2 build attempts' });
  });
});
