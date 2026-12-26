import { describeConformance, fakeJobId } from '@bulig/plugin-sdk/conformance';
import plugin from '../src/index.ts';

const J1 = fakeJobId(1);
const ev = (type: string, payload: unknown = {}) => ({ type, jobId: J1, payload });
const done = (stage: string, result: string) => ev('stage.completed', { stage, ok: true, result });
const SCOPE = 'PLAN\nSCOPE:\n- README.md';
// The fake store numbers stages in the order they open. A grant names the approval stage it answers.
// Memory's answer to the first recall of job 1 (ADR 0016 point 5): the plan waits for it, at most 5 s.
const recalled = (source = 'memory') => ({ type: 'memory.recalled', jobId: J1, source, payload: { items: [{ id: 'a1', type: 'fact', scope: 'repo:none', source: 'lesson', text: 'A note.' }], requestedBy: 'pipeline-dev', ref: 'recall-1' } });
const stageNo = (n: number) => `00000000-0000-4000-9000-${String(n).padStart(12, '0')}`;

describeConformance('pipeline-dev', {
  strictEmits: true,
  load: () => plugin,
  invalidConfigs: [
    { config: { scopeMode: 'loose' }, reason: 'scopeMode is neither enforce nor warn' },
    { config: { stageResultEvent: 'stage.done' }, reason: 'stageResultEvent is not one of the three events' },
    { config: { recall: 'always' }, reason: 'recall is neither shadow nor inject' },
    { config: { recall: true }, reason: 'recall is not a string' },
    { config: { experiment: 'no-such-experiment' }, reason: 'experiment names a folder that is not there' },
    { config: { experiment: '../prompts' }, reason: 'experiment is not a plain name' },
    { config: { eyes: { site: { path: '/tmp/none', checks: [{ url: 'https://example.test/' }] } } }, reason: 'eyes checks with no deploy block' },
    { config: { eyes: { site: { path: '/tmp/none', deploy: { source: 'github', environment: 'P', pollMs: 10 } } } }, reason: 'eyes pollMs under the floor' },
  ],
  scenarios: [
    {
      name: 'a whole job, plan to merge',
      jobs: [{ repo: '/tmp/none', title: 'Add a thing' }],
      events: [
        ev('kernel.started', { plugins: ['pipeline-dev'] }),
        ev('worktree.ready', { cwd: '/tmp/none/.worktrees/x', branch: 'bulig/add-a-thing' }),
        recalled('channel-telegram'), // not memory: ignored
        recalled(),
        done('plan', SCOPE),
        done('critique', 'fine'),
        ev('approval.granted', { jobId: J1, kind: 'plan', stageId: stageNo(4) }),
        done('build', 'built'),
        ev('commit.done', { sha: 'a1', base: 'b0' }),
        ev('sync.done', { merged: true, sha: 'a1m', base: 'b1' }),
        done('test', 'VERDICT: PASS'),
        ev('commit.done', { sha: 'a2', base: 'b0' }),
        done('docs', 'documented'),
        ev('commit.done', { sha: 'a3', base: 'b0' }),
        done('review', 'VERDICT: PASS'),
        ev('pr.opened', { url: 'https://example.test/pr/1', number: 1, headSha: 'a3' }),
        ev('checks.passed', { count: 2 }),
        ev('approval.granted', { jobId: J1, kind: 'merge', stageId: stageNo(12) }),
        ev('pr.merged', { number: 1 }),
      ],
    },
    {
      // ADR 0015: after the merge, the deploy wait, the live check, the revert offer and the revert PR.
      name: 'the Eyes after a merge: deploy, live check failing, revert offer, revert PR',
      config: { eyes: { site: { path: '/tmp/none', deploy: { source: 'github', environment: 'Production' }, checks: [{ url: 'https://example.test/' }], settleMs: 0 } } },
      jobs: [
        {
          repo: '/tmp/none',
          title: 'Merged',
          status: 'running',
          stages: [
            { name: 'worktree', output: { cwd: '/tmp/none/.worktrees/x', branch: 'bulig/m' } },
            { name: 'plan', output: { result: 'p', scope: ['README.md'] } },
            { name: 'critique', output: { result: 'c' } },
            { name: 'approve-plan' },
            { name: 'build', output: { sha: 'a1' } },
            { name: 'sync', output: { merged: false } },
            { name: 'test', output: { verdict: 'PASS' } },
            { name: 'docs', output: { sha: 'a3' } },
            { name: 'review', output: { verdict: 'PASS' } },
            { name: 'pr', output: { url: 'https://example.test/pr/1', number: 1, headSha: 'a3' } },
            { name: 'checks', output: { count: 1 } },
            { name: 'approve-merge' },
            { name: 'merge', output: { number: 1, mergeSha: 'c'.repeat(40), base: 'main' } },
          ],
        },
      ],
      events: [
        ev('kernel.started'),
        ev('deploy.done', { sha: 'c'.repeat(40), deployedSha: 'c'.repeat(40), via: 'exact' }),
        ev('live.failed', { kind: 'failing', reason: 'failing', results: [{ url: 'https://example.test/', status: 500 }] }),
        ev('approval.granted', { jobId: J1, kind: 'revert', stageId: stageNo(16) }),
        ev('revert.opened', { url: 'https://example.test/pr/2', number: 2, headSha: 'd'.repeat(40) }),
      ],
    },
    {
      name: 'a job that starts, is reset after a restart, then fails and is cleaned up',
      jobs: [{ repo: '/tmp/none', title: 'Restarted', status: 'running', stages: [{ name: 'worktree', output: { cwd: '/tmp/none/.worktrees/x', branch: 'bulig/r' } }, { name: 'build', status: 'running' }] }],
      events: [ev('kernel.started'), ev('worktree.reset.done', { cwd: '/tmp/none/.worktrees/x' }), ev('worktree.failed', { error: 'no' })],
    },
    {
      name: 'the worktree cannot be made',
      jobs: [{ repo: '/tmp/none', title: 'Broken', status: 'running', stages: [{ name: 'worktree', status: 'running' }] }],
      events: [ev('worktree.failed', { error: 'not a git repo' })],
    },
    {
      name: 'a person cancels a job',
      jobs: [{ repo: '/tmp/none', title: 'Cancelled', status: 'running', stages: [{ name: 'worktree', output: { cwd: '/tmp/none/.worktrees/x', branch: 'bulig/c' } }] }],
      events: [ev('cancel.requested', { jobId: J1 }), ev('job.status', { from: 'running', to: 'cancelled' })],
    },
    {
      name: 'recall in inject mode: the notes go into the plan prompt',
      config: { recall: 'inject' },
      jobs: [{ repo: '/tmp/none', title: 'Inject', status: 'running', stages: [{ name: 'worktree', output: { cwd: '/tmp/none/.worktrees/x', branch: 'bulig/i' } }] }],
      events: [ev('kernel.started'), recalled(), done('plan', SCOPE)],
    },
    {
      name: 'a gate sits in front of the pipeline',
      config: { stageResultEvent: 'stage.screened' },
      jobs: [{ repo: '/tmp/none', title: 'Gated' }],
      events: [ev('job.created'), ev('stage.screened', { stage: 'plan', ok: true, result: SCOPE, promises: [] }), ev('stage.checked', { stage: 'plan' })],
    },
  ],
});
