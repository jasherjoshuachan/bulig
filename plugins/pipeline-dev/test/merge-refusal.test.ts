import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { finishedLines } from '../../github/test/fixtures/log-lines.ts';
import { createKernel, type Kernel } from '@bulig/core';
import { createTelegramChannel } from '../../channel-telegram/src/index.ts';
import { FakeTelegram, ME, until } from '../../channel-telegram/test/fake-telegram.ts';
import github from '../../github/src/index.ts';
import pipeline from '../src/index.ts';
import { fakeWorker, logger, settle } from './harness.ts';

// Each wait covers whole pipeline steps run with real git processes. On a loaded machine (many test runs at once) 15 s was not
// enough. It stays under the 60 s test timeout, so one slow step still fails with its own name.
const SLOW = 45_000;

const FAKE_GH = fileURLToPath(new URL('../../github/test/fixtures/fake-gh.mjs', import.meta.url));
beforeAll(() => chmodSync(FAKE_GH, 0o755));

const CHAT = 4242;
const TOKEN_ENV = 'TEST_MERGE_REFUSAL_TG_TOKEN';
const dirs: string[] = [];
const kernels: Kernel[] = [];
const fakes: FakeTelegram[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
  for (const f of fakes.splice(0)) await f.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.FAKE_GH_STATE;
  delete process.env[TOKEN_ENV];
});

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** The real pipeline, the real github plugin (with a fake gh), the real Telegram channel (with a fake Bot API). */
async function rig(ghConfig: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bulig-refusal-'));
  dirs.push(root);
  const origin = join(root, 'origin.git');
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin], { stdio: 'ignore' });
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@example.com');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-m', 'init');
  git(repo, 'push', '-u', 'origin', 'main');

  const log = join(root, 'gh.log');
  const statePath = join(root, 'gh-state.json');
  const setState = (s: Record<string, unknown>) => writeFileSync(statePath, JSON.stringify({ log, ...s }));
  setState({});
  process.env.FAKE_GH_STATE = statePath;
  const calls = () => (existsSync(log) ? finishedLines<{ args: string[] }>(readFileSync(log, 'utf8')) : []);

  const fake = await new FakeTelegram().start();
  fakes.push(fake);
  process.env[TOKEN_ENV] = fake.token;

  const k = createKernel({
    dbPath: join(root, 'db.sqlite'),
    plugins: [pipeline, github, fakeWorker({ test: 'ok\nVERDICT: PASS', review: 'ok\nVERDICT: PASS' }, []), createTelegramChannel({ sleep: async () => {} })],
    enabled: ['pipeline-dev', 'github', 'fake-worker', 'channel-telegram'],
    grants: {
      'pipeline-dev': ['merge.request', 'jobs.write'],
      github: ['git.push', 'gh.pr'],
      'channel-telegram': ['channel.send:telegram', 'approval.grant'],
    },
    pluginConfig: {
      github: { ghBin: FAKE_GH, ...ghConfig },
      'channel-telegram': { tokenEnv: TOKEN_ENV, allowedChatIds: [CHAT], allowedUserIds: [ME], apiBase: fake.apiBase, pollTimeoutSec: 0 },
    },
    logger,
  });
  kernels.push(k);
  await k.start();
  await settle(k);

  /** The text of every card of one kind, told by its buttons. */
  const cards = (kind: string) =>
    fake
      .of('sendMessage')
      .filter((c) => JSON.stringify(c.params.reply_markup ?? {}).includes(`:${kind}:`))
      .map((c) => String(c.params.text));
  /** The Approve button data on every card with buttons for one kind, oldest first. */
  const approveButtons = (jobId: string, kind: string): string[] =>
    fake
      .of('sendMessage')
      .map((c) => (c.params.reply_markup as { inline_keyboard?: { callback_data: string }[][] } | undefined)?.inline_keyboard?.[0]?.[0]?.callback_data)
      .filter((d): d is string => typeof d === 'string' && d.startsWith(`ap:${jobId}:${kind}:`));
  // Tap Approve on the nth card of that kind, as the person would.
  const approve = async (jobId: string, kind: 'plan' | 'merge', nth: number) => {
    await until(() => approveButtons(jobId, kind).length >= nth, `${kind} card ${nth}`, SLOW);
    fake.press(CHAT, 1, 'card', approveButtons(jobId, kind)[nth - 1]!);
  };
  return { k, repo, fake, setState, calls, cards, approve, approveButtons };
}

const mergeCalls = (r: Awaited<ReturnType<typeof rig>>) => r.calls().filter((c) => c.args[1] === 'merge');

describe('checks before the merge card', () => {
  it('failing checks go back to the build stage, never reach a merge card, and end the job with the check name and link once the budget is spent', async () => {
    const r = await rig();
    r.setState({ log: join(r.repo, '..', 'gh.log'), checks: [{ name: 'Typecheck & build', bucket: 'fail', link: 'https://example.test/runs/9' }] });
    const job = (await r.k.jobs.create({ repo: r.repo, title: 'Add a thing' }));
    await settle(r.k);

    await r.approve(job.id, 'plan', 1);
    await until(async () => (await r.k.jobs.get(job.id))!.status === 'failed', 'the job to fail', SLOW);

    // The person was never asked to merge, and nothing was merged.
    await new Promise((res) => setTimeout(res, 300));
    expect(r.cards('merge')).toHaveLength(0);
    const history = await r.k.history(job.id);
    expect(history.filter((e) => e.type === 'merge.requested')).toHaveLength(0);
    expect(mergeCalls(r)).toHaveLength(0);

    // Two rounds (maxBuildAttempts 2): each one syncs with main, tests, opens or updates the PR and waits for its checks.
    const names = (await r.k.jobs.stages(job.id)).map((s) => `${s.name}:${s.status}`);
    expect(names.filter((n) => /^(build|sync|pr|checks):/.test(n))).toEqual([
      'build:passed', 'sync:passed', 'pr:passed', 'checks:failed',
      'build:passed', 'sync:passed', 'pr:passed', 'checks:failed',
    ]);
    // The second build was told which check failed, with its link, and why the test stage did not catch it.
    const feedback = history.filter((e) => e.type === 'stage.requested' && (e.payload as { stage: string }).stage === 'build').map((e) => (e.payload as { prompt: string }).prompt);
    expect(feedback).toHaveLength(2);
    expect(feedback[1]).toContain('- Typecheck & build: https://example.test/runs/9');
    expect(feedback[1]).toContain('CI runs on the pull request merged with the latest base branch');

    // The reason reached Telegram, with the check name and the link. The message is sent after the job is marked failed, so wait for
    // it: a fixed pause loses the race on a busy machine.
    const failedLine = () => r.fake.texts(CHAT).filter((t) => t.includes('job failed') && t.includes('Typecheck & build'));
    await until(() => failedLine().length > 0, 'the failure in Telegram', SLOW);
    await new Promise((res) => setTimeout(res, 300)); // then check nothing else came
    const said = failedLine();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('checks still failing after 2 build attempts: checks failing: Typecheck & build');
    expect(said[0]).toContain('https://example.test/runs/9');

    // The worktree and branch are gone.
    await until(async () => (await r.k.history(job.id)).some((e) => e.type === 'worktree.cleaned'), 'the cleanup', SLOW);
    expect(existsSync(join(r.repo, '.worktrees', job.id))).toBe(false);
    expect(git(r.repo, 'branch', '--list', 'bulig/*')).toBe('');
  });

  it('a check that turns red between the card and the tap still stops the merge, with one card and the check name in Telegram', async () => {
    const r = await rig();
    const pass = [{ name: 'Typecheck & build', bucket: 'pass' }];
    const fail = [{ name: 'Typecheck & build', bucket: 'fail', link: 'https://example.test/runs/9' }];
    // The checks step reads them green; the merge step, later, reads them red (someone re-ran the check).
    r.setState({ log: join(r.repo, '..', 'gh.log'), checksSequence: [pass, fail] });
    const job = (await r.k.jobs.create({ repo: r.repo, title: 'Add a thing' }));
    await settle(r.k);

    await r.approve(job.id, 'plan', 1);
    await r.approve(job.id, 'merge', 1);
    await until(async () => (await r.k.jobs.get(job.id))!.status === 'failed', 'the job to fail', SLOW);

    await new Promise((res) => setTimeout(res, 300));
    expect(r.cards('merge')).toHaveLength(1);
    // With the real github plugin: the checks it read, and its report of what the PR changes, which found nothing to warn about.
    expect(r.cards('merge')[0]).toContain('✅ GitHub checks passed (1)');
    expect(r.cards('merge')[0]).not.toMatch(/Changed without your approval|could not check which files/);
    expect((await r.k.history(job.id)).filter((e) => e.type === 'merge.requested')).toHaveLength(1);
    expect((await r.k.history(job.id)).some((e) => e.type === 'merge.refused')).toBe(false);
    expect(mergeCalls(r)).toHaveLength(0);

    // Sent after the job is marked failed: wait for it, then check nothing else came.
    const failedLine = () => r.fake.texts(CHAT).filter((t) => t.includes('Typecheck & build') && !t.startsWith('OK to '));
    await until(() => failedLine().length > 0, 'the failure in Telegram', SLOW);
    await new Promise((res) => setTimeout(res, 300));
    const said = failedLine();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('merge failed: checks failing: Typecheck & build. Fix the failing check, then run the job again.');
    expect(said[0]).toContain('https://example.test/runs/9');

    const stages = (await r.k.jobs.stages(job.id));
    expect(stages.filter((s) => s.name === 'approve-merge')).toHaveLength(1);
    expect(stages.at(-1)).toMatchObject({ name: 'merge', status: 'failed' });
    expect(JSON.stringify(stages.at(-1)!.output)).toContain('checks failing: Typecheck & build');
    await until(async () => (await r.k.history(job.id)).some((e) => e.type === 'worktree.cleaned'), 'the cleanup', SLOW);
    expect(existsSync(join(r.repo, '.worktrees', job.id))).toBe(false);
  });

  it('pending checks that turn green send the merge card once they pass, and merge on the one approval', async () => {
    const r = await rig({ checksPollMs: 20, checksWaitMs: 20_000 });
    const pending = [{ name: 'ci', bucket: 'pending' }];
    r.setState({ log: join(r.repo, '..', 'gh.log'), checksSequence: [pending, pending, [{ name: 'ci', bucket: 'pass' }]] });
    const job = (await r.k.jobs.create({ repo: r.repo, title: 'Add a thing' }));
    await settle(r.k);

    await r.approve(job.id, 'plan', 1);
    await r.approve(job.id, 'merge', 1);
    await until(async () => (await r.k.jobs.get(job.id))!.status === 'done', 'the job to finish', SLOW);
    expect(r.cards('merge')).toHaveLength(1);
    expect(mergeCalls(r)).toHaveLength(1);
    expect((await r.k.history(job.id)).some((e) => e.type === 'merge.refused' || e.type === 'merge.failed' || e.type === 'checks.failed')).toBe(false);
    // The card went out only after the checks had passed.
    const history = (await r.k.history(job.id)).map((e) => e.type);
    expect(history.indexOf('checks.passed')).toBeGreaterThan(-1);
    expect(history.indexOf('checks.passed')).toBeLessThan(history.indexOf('approval.requested', history.indexOf('pr.opened')));
  });
});
