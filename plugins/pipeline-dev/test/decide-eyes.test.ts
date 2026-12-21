import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { decide, type Action } from '../src/decide.ts';

// decide() after the merge (ADR 0015): a pure function of the record, so the stages are built by hand.
let n = 0;
const st = (name: string, status: Stage['status'] = 'passed', output: unknown = null): Stage => ({
  id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output,
});
const run = { status: 'running' as const };
const SHA = 'a'.repeat(40);
/** A job whose PR was merged. */
const merged = (): Stage[] => [
  st('worktree', 'passed', { cwd: '/w', branch: 'b' }),
  st('plan', 'passed', { result: 'p', scope: ['src/**'] }),
  st('critique', 'passed', { result: 'c' }),
  st('approve-plan'),
  st('build', 'passed', { sha: 'h-b' }),
  st('sync', 'passed', { merged: false }),
  st('test', 'passed', { verdict: 'PASS' }),
  st('docs', 'passed', { sha: 'h' }),
  st('review', 'passed', { verdict: 'PASS' }),
  st('pr', 'passed', { number: 7, headSha: 'h', url: 'https://example.test/pull/7' }),
  st('checks', 'passed', { count: 1 }),
  st('approve-merge'),
  st('merge', 'passed', { number: 7, mergeSha: SHA, base: 'main' }),
];
const deployed = (): Stage[] => [...merged(), st('deploy', 'passed', { deployedSha: SHA, via: 'exact' })];
const liveFailed = (): Stage[] => [...deployed(), st('live', 'failed', { kind: 'failing', reason: '1 of 1 checks failing' })];
const hostFailed = (): Stage[] => [...merged(), st('deploy', 'failed', { kind: 'failed', reason: 'the host said failure' })];

const table: [string, Stage[], Action][] = [
  ['no deploy stage yet: ask for the deploy wait', merged(), { kind: 'deploy' }],
  ['deploy running: wait', [...merged(), st('deploy', 'running')], { kind: 'wait' }],
  ['deploy skipped (no Eyes entry): done', [...merged(), st('deploy', 'passed', { skipped: 'no Eyes entry for this repo' })], { kind: 'done' }],
  ['deploy timed out: done, nothing offered on a guess', [...merged(), st('deploy', 'failed', { kind: 'timeout', reason: 'r' })], { kind: 'done' }],
  ['deploy read errors: done', [...merged(), st('deploy', 'failed', { kind: 'error', reason: 'r' })], { kind: 'done' }],
  ['deploy stopped by /cancel: done', [...merged(), st('deploy', 'failed', { stopped: true })], { kind: 'done' }],
  ['deploy interrupted by a restart: ask again', [...merged(), st('deploy', 'failed', { interrupted: true })], { kind: 'deploy' }],
  ['host said the build failed: offer the revert', hostFailed(), { kind: 'approve', which: 'revert' }],
  ['deploy done: look at the live site', deployed(), { kind: 'live' }],
  ['live running: wait', [...deployed(), st('live', 'running')], { kind: 'wait' }],
  ['live passed: done', [...deployed(), st('live', 'passed', { results: [] })], { kind: 'done' }],
  ['live skipped (no checks): done', [...deployed(), st('live', 'passed', { skipped: 'no checks are set for this repo' })], { kind: 'done' }],
  ['live could not run: done', [...deployed(), st('live', 'failed', { kind: 'error', reason: 'r' })], { kind: 'done' }],
  ['live interrupted: ask again', [...deployed(), st('live', 'failed', { interrupted: true })], { kind: 'live' }],
  ['live failing: offer the revert', liveFailed(), { kind: 'approve', which: 'revert' }],
  ['revert offer open: wait', [...liveFailed(), st('approve-revert', 'running')], { kind: 'wait' }],
  ['revert denied: done, the change is kept', [...liveFailed(), st('approve-revert', 'failed', { deniedBy: 'x' })], { kind: 'done' }],
  ['revert offer stopped: done', [...liveFailed(), st('approve-revert', 'failed', { stopped: true })], { kind: 'done' }],
  ['revert offer never sent: ask again', [...liveFailed(), st('approve-revert', 'failed', { interrupted: true })], { kind: 'approve', which: 'revert' }],
  ['revert approved: open the revert PR', [...liveFailed(), st('approve-revert')], { kind: 'revert' }],
  ['revert approved after a failed deploy: open the revert PR', [...hostFailed(), st('approve-revert')], { kind: 'revert' }],
  ['revert running: wait', [...liveFailed(), st('approve-revert'), st('revert', 'running')], { kind: 'wait' }],
  ['revert PR opened: done', [...liveFailed(), st('approve-revert'), st('revert', 'passed', { url: 'u' })], { kind: 'done' }],
  ['revert conflicted: done', [...liveFailed(), st('approve-revert'), st('revert', 'failed', { conflicts: ['a'] })], { kind: 'done' }],
  ['revert interrupted: ask again', [...liveFailed(), st('approve-revert'), st('revert', 'failed', { interrupted: true })], { kind: 'revert' }],
];

describe('decide(): the Eyes after the merge (ADR 0015)', () => {
  it.each(table)('%s', (_why, stages, want) => {
    expect(decide(run, stages, 2)).toEqual(want);
  });

  it('a job already done stays done, whatever the Eyes stages say', () => {
    expect(decide({ status: 'done' }, [...liveFailed(), st('approve-revert', 'running')], 2)).toEqual({ kind: 'done' });
  });

  it('never fails or cancels the job after a merge', () => {
    for (const [, stages] of table) expect(['fail', 'cancelled']).not.toContain(decide(run, stages, 2).kind);
  });

  it('reads only stages after the merge that passed: a deploy before a refused-then-passed merge does not count', () => {
    const m = merged();
    const stages = [...m.slice(0, -1), st('merge', 'failed', { refused: 'x' }), st('deploy', 'passed', { skipped: 'old' }), st('approve-merge'), st('merge', 'passed', { number: 7, mergeSha: SHA, base: 'main' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'deploy' });
  });
});
