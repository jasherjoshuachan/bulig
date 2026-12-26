import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { decide } from '../src/decide.ts';

// decide() is a pure function of the recorded stages, so these build stage lists by hand.
let n = 0;
const st = (name: string, status: Stage['status'] = 'passed', output: unknown = null): Stage => ({
  id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output,
});
const run = { status: 'running' as const };
/** Everything up to an approved plan. */
const planned = (): Stage[] => [
  st('worktree', 'passed', { cwd: '/w', branch: 'b' }),
  st('plan', 'passed', { result: 'p', scope: ['src/**'] }),
  st('critique', 'passed', { result: 'c' }),
  st('approve-plan'),
];
/** One build round that got as far as an open PR. */
const round = (head: string): Stage[] => [
  st('build', 'passed', { result: 'b', sha: `${head}-b` }),
  st('sync', 'passed', { merged: true, sha: `${head}-m`, base: 'base1' }),
  st('test', 'passed', { verdict: 'PASS', sha: `${head}-t` }),
  st('docs', 'passed', { sha: head, base: 'base1' }),
  st('review', 'passed', { verdict: 'PASS' }),
  st('pr', 'passed', { number: 1, headSha: head, url: 'https://example.test/pull/1' }),
];
const failing = (kind: 'failing' | 'pending' | 'nochecks' | 'error', reason: string, checks?: { name: string; link?: string }[]) =>
  st('checks', 'failed', { kind, reason, ...(checks && { failing: checks }) });

describe('decide(): sync with the latest base before each test stage', () => {
  it('asks for a sync after the build passes, and the test stage only after the sync passed', () => {
    const built = [...planned(), st('build', 'passed', { sha: 'a' })];
    expect(decide(run, built, 2)).toEqual({ kind: 'sync' });
    expect(decide(run, [...built, st('sync', 'running')], 2)).toEqual({ kind: 'wait' });
    expect(decide(run, [...built, st('sync', 'passed', { merged: false })], 2)).toEqual({ kind: 'stage', name: 'test' });
  });

  it('syncs again in every build round: a sync from the round before does not count', () => {
    const first = [...planned(), st('build'), st('sync'), st('test', 'failed', { verdict: 'FAIL', result: 'broken' })];
    expect(decide(run, first, 2)).toMatchObject({ kind: 'stage', name: 'build' });
    const rebuilt = [...first, st('build')];
    expect(decide(run, rebuilt, 2)).toEqual({ kind: 'sync' });
    expect(decide(run, [...rebuilt, st('sync')], 2)).toEqual({ kind: 'stage', name: 'test' });
  });

  it('a sync conflict fails the job, naming the conflicting files', () => {
    const stages = [...planned(), st('build'), st('sync', 'failed', { error: 'merging conflicts', conflicts: ['src/a.ts', 'src/nav.tsx'] })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'fail', reason: 'the latest base branch could not be merged into the job branch: conflicts in src/a.ts, src/nav.tsx' });
  });

  it('names at most a few files in a long conflict list', () => {
    const files = Array.from({ length: 12 }, (_, i) => `src/f${i}.ts`);
    const stages = [...planned(), st('build'), st('sync', 'failed', { error: 'x', conflicts: files })];
    expect(decide(run, stages, 2)).toMatchObject({ kind: 'fail', reason: expect.stringMatching(/src\/f7\.ts and 4 more$/) });
  });

  it('a sync that failed some other way fails the job with its error', () => {
    const stages = [...planned(), st('build'), st('sync', 'failed', { error: 'git fetch failed (exit 128): no route' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'fail', reason: 'sync failed: git fetch failed (exit 128): no route' });
  });

  it('a sync cut off by a restart is ignored and runs again', () => {
    const stages = [...planned(), st('build'), st('sync', 'failed', { interrupted: true, error: 'process stopped mid-stage' }), st('reset')];
    expect(decide(run, stages, 2)).toEqual({ kind: 'sync' });
  });
});

describe('decide(): wait for the PR checks before the merge card', () => {
  it('asks for the checks after the PR opens, and the merge card only after they passed', () => {
    const opened = [...planned(), ...round('h1')];
    expect(decide(run, opened, 2)).toEqual({ kind: 'checks' });
    expect(decide(run, [...opened, st('checks', 'running')], 2)).toEqual({ kind: 'wait' });
    expect(decide(run, [...opened, st('checks', 'passed', { count: 3 })], 2)).toEqual({ kind: 'approve', which: 'merge' });
  });

  it('failing checks go back to the build stage, with the failing checks and their links in the feedback', () => {
    const stages = [...planned(), ...round('h1'), failing('failing', 'checks failing: Typecheck & build', [{ name: 'Typecheck & build', link: 'https://example.test/runs/9' }, { name: 'lint' }])];
    const action = decide(run, stages, 2);
    expect(action).toMatchObject({ kind: 'stage', name: 'build' });
    const feedback = (action as { feedback: string }).feedback;
    expect(feedback).toContain('checks failing: Typecheck & build');
    expect(feedback).toContain('- Typecheck & build: https://example.test/runs/9');
    expect(feedback).toContain('- lint');
    expect(feedback).toContain('CI runs on the pull request merged with the latest base branch');
    expect(feedback).toContain('The next test stage runs on the branch merged with the latest base.');
  });

  it('failing checks fail the job once the build budget is spent, with the checks for the message', () => {
    const checks = [{ name: 'ci', link: 'https://example.test/runs/1' }];
    const stages = [...planned(), ...round('h1'), failing('failing', 'checks failing: ci', checks), ...round('h2'), failing('failing', 'checks failing: ci', checks)];
    expect(decide(run, stages, 2)).toEqual({ kind: 'fail', reason: 'checks still failing after 2 build attempts: checks failing: ci', checks });
    // With a bigger budget the same record goes back to build again.
    expect(decide(run, stages, 3)).toMatchObject({ kind: 'stage', name: 'build' });
  });

  it('pending, no checks and unreadable checks fail the job with the reason, without a rebuild', () => {
    for (const kind of ['pending', 'nochecks', 'error'] as const) {
      const stages = [...planned(), ...round('h1'), failing(kind, `it was ${kind}`)];
      expect(decide(run, stages, 5)).toEqual({ kind: 'fail', reason: `checks failed: it was ${kind}` });
    }
  });

  it('after a rebuild the whole tail runs again: sync, test, docs, review, a second PR request, then its checks, then the card', () => {
    let stages = [...planned(), ...round('h1'), failing('failing', 'checks failing: ci', [{ name: 'ci' }]), st('build')];
    expect(decide(run, stages, 2)).toEqual({ kind: 'sync' });
    stages = [...stages, st('sync')];
    expect(decide(run, stages, 2)).toEqual({ kind: 'stage', name: 'test' });
    stages = [...stages, st('test', 'passed', { verdict: 'PASS' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'stage', name: 'docs' });
    stages = [...stages, st('docs', 'passed', { sha: 'h2' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'stage', name: 'review' });
    stages = [...stages, st('review', 'passed', { verdict: 'PASS' })];
    // The PR of the first round does not count: the new commits must be pushed to it.
    expect(decide(run, stages, 2)).toEqual({ kind: 'pr' });
    stages = [...stages, st('pr', 'passed', { number: 1, headSha: 'h2' })];
    // Nor do the first round's failed checks.
    expect(decide(run, stages, 2)).toEqual({ kind: 'checks' });
    stages = [...stages, st('checks', 'passed', { count: 1 })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'approve', which: 'merge' });
    stages = [...stages, st('approve-merge')];
    expect(decide(run, stages, 2)).toEqual({ kind: 'merge' });
    // After the merge come the Eyes (ADR 0015), starting with the deploy wait.
    expect(decide(run, [...stages, st('merge')], 2)).toEqual({ kind: 'deploy' });
  });

  it('a checks stage cut off by a restart is ignored and runs again; it resets nothing', () => {
    const stages = [...planned(), ...round('h1'), st('checks', 'failed', { interrupted: true, error: 'process stopped mid-stage' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'checks' });
  });

  it('a refused merge after passing checks asks for the merge again, not for the checks', () => {
    const stages = [...planned(), ...round('h1'), st('checks', 'passed', { count: 1 }), st('approve-merge'), st('merge', 'failed', { refused: 'gh hiccup' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'approve', which: 'merge', renewed: true });
  });

  it('a checks stage closed with only an error (its request was lost) fails the job with that error', () => {
    const stages = [...planned(), ...round('h1'), st('checks', 'failed', { error: 'could not announce checks.requested: store down' })];
    expect(decide(run, stages, 2)).toEqual({ kind: 'fail', reason: 'checks failed: could not announce checks.requested: store down' });
  });
});

describe('decide(): a draft job stops at its pull request (ADR 0019)', () => {
  const draft = { status: 'running' as const, title: '[draft] Fix the footer' };
  const upToPr = () => [...planned(), ...round('h1')];
  const green = () => [...upToPr(), st('checks', 'passed', { count: 1 })];

  it('asks for the plan and waits for the checks like any job, then ends done and never asks for the last approval', () => {
    expect(decide(draft, planned().slice(0, 3), 2)).toEqual({ kind: 'approve', which: 'plan' });
    expect(decide(draft, upToPr(), 2)).toEqual({ kind: 'checks' });
    expect(decide(draft, green(), 2)).toEqual({ kind: 'done' });
    expect(decide({ ...draft, title: 'Fix the [draft] banner' }, green(), 2)).toMatchObject({ kind: 'approve' });
  });

  it('failing checks still go back to the build stage', () => {
    expect(decide(draft, [...upToPr(), failing('failing', 'Test failed')], 2)).toMatchObject({ kind: 'stage', name: 'build' });
  });
});
