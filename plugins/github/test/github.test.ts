import { execFile, execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { finishedLines } from './fixtures/log-lines.ts';
import { createKernel, SqliteStore, type Store } from '@bulig/core';
import { definePlugin, type BuligEvent } from '@bulig/plugin-sdk';
import { slowStore } from '../../../packages/core/test/slow-store.ts';
import { changedPathsSince, pinGitDir, resolveBaseCommit } from '@bulig/git';
import { CANARY_MARKER } from '@bulig/secret-scan';
import github, { checksFromApi, judgeChecks, type CheckRunEntry, type StatusEntry } from '../src/index.ts';

/** The scope the older tests commit under: every file they write is a .txt file. */
const SCOPE_TXT = ['*.txt'];
const FAKE_GH = fileURLToPath(new URL('./fixtures/fake-gh.mjs', import.meta.url));
const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env.FAKE_GH_STATE;
  delete process.env.TEST_GH_TOKEN;
});
beforeAll(() => chmodSync(FAKE_GH, 0o755));

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A bare "origin" and a working clone of it with one commit on main. */
function repos() {
  const root = mkdtempSync(join(tmpdir(), 'bulig-gh-'));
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
  return { root, origin, repo };
}

/** Every event the github plugin answers with. The test driver listens to all of them. */
const ANSWERS = [
  'worktree.ready', 'worktree.failed', 'worktree.cleaned', 'worktree.cleanup.failed', 'worktree.reset.done', 'worktree.reset.failed', 'commit.done', 'commit.failed',
  'sync.done', 'sync.failed', 'pr.opened', 'pr.failed', 'checks.passed', 'checks.failed', 'pr.merged', 'merge.refused', 'merge.failed',
  'deploy.done', 'deploy.failed',
  'revert.opened', 'revert.failed',
];

/** `store` wraps the kernel's SQLite store, for tests that need slow or stuck store calls. */
async function setup(
  config: Record<string, unknown> = {},
  grants = ['git.push', 'gh.pr'],
  kernelExtra: { store?: (inner: Store) => Store; storeTimeoutMs?: number; storeRetryMs?: number } = {},
) {
  const { root, origin, repo } = repos();
  const log = join(root, 'gh.log');
  const statePath = join(root, 'gh-state.json');
  const setState = (s: Record<string, unknown>) => writeFileSync(statePath, JSON.stringify({ log, ...s }));
  setState({});
  process.env.FAKE_GH_STATE = statePath;

  const seen: BuligEvent[] = [];
  let fire: (type: string, payload: unknown, jobId?: string) => void = () => {};
  const driver = definePlugin({
    manifest: {
      name: 'driver',
      version: '0.1.0',
      sdk: '1',
      description: 'test driver',
      subscribes: ANSWERS,
      emits: ['worktree.requested', 'worktree.cleanup.requested', 'worktree.reset.requested', 'commit.requested', 'sync.requested', 'pr.requested', 'checks.requested', 'merge.requested', 'deploy.requested', 'revert.requested'],
      needs: ['merge.request', 'revert.request'],
    },
    register(ctx) {
      for (const t of ANSWERS) {
        ctx.on(t, (e) => void seen.push(e));
      }
      fire = (type, payload, jobId) => ctx.emit(type, payload, jobId);
    },
  });
  const k = createKernel({
    ...(kernelExtra.store ? { store: kernelExtra.store(new SqliteStore(join(root, 'db.sqlite'))) } : { dbPath: join(root, 'db.sqlite') }),
    ...(kernelExtra.storeTimeoutMs !== undefined && { storeTimeoutMs: kernelExtra.storeTimeoutMs }),
    ...(kernelExtra.storeRetryMs !== undefined && { storeRetryMs: kernelExtra.storeRetryMs }),
    plugins: [github, driver],
    enabled: ['github', 'driver'],
    grants: { github: grants, driver: ['merge.request', 'revert.request'] },
    pluginConfig: { github: { ghBin: FAKE_GH, ...config } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  await k.start();
  const job = (await k.jobs.create({ repo, title: 'x' }));
  // The nth event of a type (1 based), for a test that asks the same thing twice.
  const waitFor = async (type: string, nth = 1) => {
    // A generous deadline on a clock no test fakes: each step runs real git and a real node process, which a busy machine slows many times over.
    const end = performance.now() + 45_000;
    for (;;) {
      const hit = seen.filter((e) => e.type === type)[nth - 1];
      if (hit) return hit;
      if (performance.now() > end) throw new Error(`timed out waiting for ${type}; saw ${seen.map((e) => e.type)}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const calls = () =>
    existsSync(log) ? finishedLines<{ args: string[]; token: string | null }>(readFileSync(log, 'utf8')) : [];
  return { k, job, repo, origin, root, seen, fire: (t: string, p: unknown, jobId = job.id) => fire(t, p, jobId), waitFor, setState, calls };
}

/** Request a worktree, add a file, open a PR. Returns the opened event payload. */
async function openPr(h: Awaited<ReturnType<typeof setup>>, branch = 'bulig/x-1') {
  h.fire('worktree.requested', { repoPath: h.repo, branch });
  const ready = (await h.waitFor('worktree.ready')).payload as { cwd: string };
  writeFileSync(join(ready.cwd, 'new.txt'), 'hello\n');
  h.fire('commit.requested', { cwd: ready.cwd, message: 'Add new.txt', scope: SCOPE_TXT });
  const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
  h.fire('pr.requested', { cwd: ready.cwd, branch, title: 'Add new.txt', body: 'because', expectSha: sha });
  const opened = (await h.waitFor('pr.opened')).payload as { url: string; number: number; headSha: string };
  return { cwd: ready.cwd, branch, ...opened };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (cond: () => boolean, ms = 45_000) => {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error('timed out waiting for a condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** A read of the checks: `gh api` on the approved commit's check runs (gh 2.45 has no `gh pr checks --json`). */
const readsChecks = (c: { args: string[] }) => c.args[0] === 'api' && c.args.some((a) => /\/check-runs\?/.test(a));

/**
 * Stop the wall clock the wait is measured on (Date only: timers and processes run as usual), so the grace and checksWaitMs run out
 * only when the test moves time on, however long a read of the checks takes on this machine. Returns the move.
 */
const freezeClock = () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  return (ms: number) => void vi.setSystemTime(Date.now() + ms);
};

describe('checksFromApi', () => {
  // Recorded on 22 Oct 2026 for the same PR head: gh 2.45.0 (the Ubuntu 24.04 gh) running
  // `gh api --paginate repos/<o>/<r>/commits/<sha>/check-runs?filter=latest&per_page=100 --jq '.check_runs[]'` and
  // `.../status?per_page=100 --jq '.statuses[]'` (each line cut down to the fields shown), and gh 2.102 running
  // `gh pr checks --json name,bucket,state,link`. The plugin's verdict must be newer gh's verdict.
  const recorded = fileURLToPath(new URL('./fixtures/gh-recorded/', import.meta.url));
  const lines = <T,>(file: string) => readFileSync(join(recorded, file), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
  const sorted = (list: { name?: string; bucket?: string; state?: string; link?: string }[]) =>
    list.map((c) => ({ name: c.name, bucket: c.bucket, state: c.state, link: c.link || undefined })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  const verdict = (l: Parameters<typeof judgeChecks>[0]) => {
    const v = judgeChecks(l);
    return { failing: v.failing.sort(), pending: v.pending.sort() };
  };
  for (const [pr, shape] of [
    ['kubernetes_kubernetes_143289', '14 commit statuses (prow), failing and pending'],
    ['vercel_next-js_100545', '120 check runs (two pages), passing and skipped'],
    ['jasherjoshuachan_bulig_64', 'one Actions check run'],
  ] as const) {
    it(`matches gh pr checks --json on recorded output: ${shape}`, () => {
      const got = checksFromApi(lines<CheckRunEntry>(`${pr}.gh245-check-runs.jsonl`), lines<StatusEntry>(`${pr}.gh245-status.jsonl`));
      const checks = JSON.parse(readFileSync(join(recorded, `${pr}.gh2102-pr-checks.json`), 'utf8')) as { name: string; bucket: string; state: string; link: string }[];
      expect(got.length).toBeGreaterThan(0);
      expect(sorted(got)).toEqual(sorted(checks));
      expect(verdict(got)).toEqual(verdict(checks));
    });
  }

  it('maps every state gh knows to its bucket, for check runs and statuses, and anything else to pending', () => {
    const run = (status: string, conclusion: string | null = null) => ({ name: `${status}-${conclusion ?? ''}`, status, conclusion });
    const buckets = (runs: CheckRunEntry[], statuses: StatusEntry[] = []) => checksFromApi(runs, statuses).map((c) => `${c.name}=${c.bucket}`);
    expect(
      buckets([
        run('completed', 'success'), run('completed', 'skipped'), run('completed', 'neutral'), run('completed', 'failure'),
        run('completed', 'timed_out'), run('completed', 'action_required'), run('completed', 'startup_failure'), run('completed', 'cancelled'), run('completed', 'stale'),
        run('in_progress'), run('queued'), run('waiting'), run('pending'), run('requested'),
      ]),
    ).toEqual([
      'completed-success=pass', 'completed-skipped=skipping', 'completed-neutral=skipping', 'completed-failure=fail',
      'completed-timed_out=fail', 'completed-action_required=fail', 'completed-startup_failure=fail', 'completed-cancelled=cancel', 'completed-stale=pending',
      'in_progress-=pending', 'queued-=pending', 'waiting-=pending', 'pending-=pending', 'requested-=pending',
    ]);
    const ctx = (state: string) => ({ context: `ctx-${state}`, state });
    expect(buckets([], [ctx('success'), ctx('failure'), ctx('error'), ctx('pending'), ctx('mystery')])).toEqual([
      'ctx-success=pass', 'ctx-failure=fail', 'ctx-error=fail', 'ctx-pending=pending', 'ctx-mystery=pending',
    ]);
    expect(checksFromApi([{ name: 'r', status: 'completed', conclusion: 'success', details_url: 'https://d' }], [{ context: 'ci/x', state: 'success', target_url: 'https://t' }])).toEqual([
      { name: 'r', bucket: 'pass', state: 'SUCCESS', link: 'https://d' },
      { name: 'ci/x', bucket: 'pass', state: 'SUCCESS', link: 'https://t' },
    ]);
    expect(checksFromApi([], [])).toEqual([]);
  });

  it('never lets a later passing push run hide a failed pull_request run of the same check', () => {
    // Same name, same workflow, two check suites (two events). gh without the event would keep only the newer one.
    const list = checksFromApi(
      [
        { name: 'verify', status: 'completed', conclusion: 'failure', details_url: 'https://example.test/pull_request/1' },
        { name: 'verify', status: 'completed', conclusion: 'success', details_url: 'https://example.test/push/2' },
      ],
      [],
    );
    expect(judgeChecks(list)).toEqual({ failing: ['verify'], pending: [] });
  });
});

describe('judgeChecks', () => {
  it('sorts passing, failing and pending', () => {
    expect(judgeChecks([{ name: 'a', bucket: 'pass' }, { name: 'b', bucket: 'skipping' }])).toEqual({ failing: [], pending: [] });
    expect(judgeChecks([{ name: 'a', bucket: 'fail' }, { name: 'b', bucket: 'pending' }, { name: 'c', bucket: 'cancel' }])).toEqual({
      failing: ['a', 'c'],
      pending: ['b'],
    });
    expect(judgeChecks([{ name: 'odd', bucket: 'mystery' }]).pending).toEqual(['odd']);
  });
});

describe('worktree start point', () => {
  const ready = async (h: Awaited<ReturnType<typeof setup>>, branch: string) => {
    h.fire('worktree.requested', { repoPath: h.repo, branch });
    return (await h.waitFor('worktree.ready')).payload as { cwd: string; branch: string; base?: string };
  };

  it('starts at the base tip even when the checkout sits on a feature branch with extra commits', async () => {
    const h = await setup();
    git(h.repo, 'checkout', '-b', 'feature');
    writeFileSync(join(h.repo, 'feature.txt'), 'unrelated\n');
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'unrelated feature work');
    const { cwd, base } = await ready(h, 'bulig/s-1');
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('0');
    expect(git(cwd, 'merge-base', 'HEAD', 'main')).toBe(git(h.repo, 'rev-parse', 'main'));
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(git(h.repo, 'rev-parse', 'main'));
    expect(existsSync(join(cwd, 'feature.txt'))).toBe(false);
    expect(base).toMatch(/^origin\//);
  });

  it('starts from origin/main when the local main is behind it', async () => {
    const h = await setup();
    const other = join(h.root, 'other');
    execFileSync('git', ['clone', h.origin, other], { stdio: 'ignore' });
    git(other, 'config', 'user.email', 'test@example.com');
    git(other, 'config', 'user.name', 'Test');
    writeFileSync(join(other, 'newer.txt'), 'newer\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'newer on origin');
    git(other, 'push', 'origin', 'main');
    const staleLocal = git(h.repo, 'rev-parse', 'main');
    const { cwd, base } = await ready(h, 'bulig/s-2');
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'));
    expect(git(cwd, 'rev-parse', 'HEAD')).not.toBe(staleLocal);
    expect(existsSync(join(cwd, 'newer.txt'))).toBe(true);
    expect(base).toMatch(/^origin\//);
    expect(() => git(cwd, 'config', '--get', 'branch.bulig/s-2.remote')).toThrow(); // --no-track
  });

  it('falls back to the local base when there is no remote', async () => {
    const h = await setup();
    git(h.repo, 'remote', 'remove', 'origin');
    git(h.repo, 'checkout', '-b', 'feature');
    writeFileSync(join(h.repo, 'feature.txt'), 'unrelated\n');
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'unrelated feature work');
    const { cwd, base } = await ready(h, 'bulig/s-3');
    expect(base).toBe('main');
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(git(h.repo, 'rev-parse', 'main'));
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('0');
  });

  it('fails the request when the fetch fails for a reason that will not pass', async () => {
    const h = await setup();
    git(h.repo, 'remote', 'set-url', 'origin', join(h.root, 'does-not-exist.git'));
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/s-4' });
    const failed = (await h.waitFor('worktree.failed')).payload as { error: string };
    expect(failed.error).toMatch(/git fetch failed/);
    expect(existsSync(join(h.repo, '.worktrees'))).toBe(false);
  });
  it('uses one base for the worktree start and the commit base, even when the configured base is stale locally', async () => {
    const h = await setup({ baseBranch: 'develop' });
    git(h.repo, 'branch', 'develop');
    git(h.repo, 'push', 'origin', 'develop');
    const other = join(h.root, 'other-dev');
    execFileSync('git', ['clone', '-b', 'develop', h.origin, other], { stdio: 'ignore' });
    git(other, 'config', 'user.email', 'test@example.com');
    git(other, 'config', 'user.name', 'Test');
    writeFileSync(join(other, 'dev.txt'), 'dev\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'develop moves on');
    git(other, 'push', 'origin', 'develop');
    const tip = git(other, 'rev-parse', 'HEAD');
    expect(git(h.repo, 'rev-parse', 'develop')).not.toBe(tip); // the local copy lags
    const { cwd } = await ready(h, 'bulig/s-5');
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(tip);
    writeFileSync(join(cwd, 'job.txt'), 'job\n');
    h.fire('commit.requested', { cwd, message: 'job work', scope: SCOPE_TXT });
    const { base } = (await h.waitFor('commit.done')).payload as { base: string };
    expect(base).toBe(tip);
    expect(git(cwd, 'rev-list', '--count', `${base}..HEAD`)).toBe('1');
  });

  it('fails the request when the configured baseBranch exists nowhere', async () => {
    const h = await setup({ baseBranch: 'no-such-branch' });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/s-6' });
    const failed = (await h.waitFor('worktree.failed')).payload as { error: string };
    expect(failed.error).toMatch(/baseBranch "no-such-branch" was not found/);
    expect(existsSync(join(h.repo, '.worktrees'))).toBe(false);
  });
});

describe('github config', () => {
  it('refuses to start when only one of authorName and authorEmail is set', async () => {
    await expect(setup({ authorName: 'Bot' })).rejects.toThrow(/authorName and authorEmail/);
    await expect(setup({ authorEmail: 'bot@example.com' })).rejects.toThrow(/authorName and authorEmail/);
  });

  describe('timing settings', () => {
    const quiet = { debug() {}, info() {}, warn() {}, error() {} };
    /** Start the plugin alone and stop it again. No repository: a refusal comes before any git or gh call. */
    const startWith = async (config: Record<string, unknown>) => {
      const root = mkdtempSync(join(tmpdir(), 'bulig-gh-'));
      dirs.push(root);
      const k = createKernel({
        dbPath: join(root, 'db.sqlite'),
        plugins: [github],
        enabled: ['github'],
        grants: { github: ['git.push', 'gh.pr'] },
        pluginConfig: { github: config },
        logger: quiet,
      });
      try {
        await k.start();
      } finally {
        await k.stop();
      }
    };
    const LIMITS: [name: string, min: number, max: number][] = [
      ['checksWaitMs', 0, 86_400_000],
      ['checksGraceMs', 0, 86_400_000],
      ['checksPollMs', 1, 3_600_000],
      ['ghTimeoutMs', 1, 3_600_000],
      ['tries', 1, 10],
      ['retryDelayMs', 0, 600_000],
    ];
    const BAD: [value: unknown, shown: string][] = [
      ['15m', '"15m"'],
      ['900000', '"900000"'],
      ['5', '"5"'],
      ['', '""'],
      [-1, '-1'],
      [1.5, '1.5'],
      [NaN, 'NaN'],
      [Infinity, 'Infinity'],
      [-Infinity, '-Infinity'],
      [2_147_483_648, '2147483648'],
      [null, 'null'],
      [true, 'true'],
      [[5], '[ 5 ]'],
      [{}, '{}'],
      [5n, '5n'],
    ];
    const good = Object.fromEntries(LIMITS.map(([name]) => [name, 5]));

    describe.each(LIMITS)('%s', (name, min, max) => {
      const bad: typeof BAD = [...BAD, [min - 1, String(min - 1)], [max + 1, String(max + 1)]];
      it.each(bad)('%o stops the start, and the error names the setting', async (value, shown) => {
        const error = new Error(`github: ${name} must be a whole number from ${min} to ${max}, not ${shown}`);
        await expect(startWith({ [name]: value })).rejects.toThrow(error);
        await expect(startWith({ ...good, [name]: value })).rejects.toThrow(error);
      });

      it.each([min, max, undefined])('%s starts', async (value) => {
        await startWith({ [name]: value });
      });
    });

    it('starts with no settings, and with every setting at its most', async () => {
      await startWith({});
      await startWith(Object.fromEntries(LIMITS.map(([name, , max]) => [name, max])));
    });

    it('a checksWaitMs of 0 reads the checks once and gives up when they are pending', async () => {
      const h = await setup({ checksWaitMs: 0 });
      const pr = await openPr(h);
      h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
      h.fire('checks.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
      expect((await h.waitFor('checks.failed')).payload).toMatchObject({ kind: 'pending' });
      expect(h.calls().filter((c) => readsChecks(c)).length).toBe(1);
    });

    it('a bad value on a restart stops the start before any gh call for a job that waits for its checks; a good one then works', async () => {
      const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
      const pr = await openPr(h);
      const ask = { cwd: pr.cwd, number: pr.number, headSha: pr.headSha };
      h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
      h.fire('checks.requested', ask);
      await until(() => h.calls().some((c) => readsChecks(c)));
      await h.k.stop();

      const answers: string[] = [];
      // What the pipeline does for an unfinished checks stage: it asks again once the kernel runs.
      const asker = definePlugin({
        manifest: {
          name: 'asker',
          version: '0.1.0',
          sdk: '1',
          description: 'asks for the checks again after a restart',
          subscribes: ['kernel.started', 'checks.passed', 'checks.failed'],
          emits: ['checks.requested'],
        },
        register(ctx) {
          ctx.on('kernel.started', () => void ctx.emit('checks.requested', ask, h.job.id));
          for (const t of ['checks.passed', 'checks.failed']) ctx.on(t, (e) => void answers.push(e.type));
        },
      });
      const restart = (config: Record<string, unknown>) =>
        createKernel({
          dbPath: join(h.root, 'db.sqlite'),
          plugins: [asker, github],
          enabled: ['asker', 'github'],
          grants: { github: ['git.push', 'gh.pr'] },
          pluginConfig: { github: { ghBin: FAKE_GH, ...config } },
          logger: quiet,
        });
      const before = h.calls().length;
      const refused = restart({ checksWaitMs: '15m' });
      await expect(refused.start()).rejects.toThrow('github: checksWaitMs must be a whole number');
      await refused.stop();
      expect(h.calls().length).toBe(before);

      h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] });
      const restarted = restart({ checksPollMs: 20 });
      await restarted.start();
      await until(() => answers.length > 0);
      await restarted.stop();
      expect(answers).toEqual(['checks.passed']);
    });
  });
});

describe('worktree.cleanup.requested', () => {
  it('removes the worktree and the local branch, but not the branch on origin', async () => {
    const h = await setup();
    const pr = await openPr(h, 'bulig/k-1'); // pushed, so origin has the branch
    expect(git(h.origin, 'branch', '--list', 'bulig/k-1')).not.toBe('');
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/k-1' });
    await h.waitFor('worktree.cleaned');
    expect(existsSync(pr.cwd)).toBe(false);
    expect(git(h.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(h.repo, 'branch', '--list', 'bulig/k-1')).toBe('');
    expect(git(h.origin, 'branch', '--list', 'bulig/k-1')).not.toBe('');
  });

  it('removes a worktree that has uncommitted work in it', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/k-2' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'unsaved.txt'), 'x\n');
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/k-2' });
    await h.waitFor('worktree.cleaned');
    expect(existsSync(cwd)).toBe(false);
    expect(git(h.repo, 'branch', '--list', 'bulig/k-2')).toBe('');
  });

  it('is safe to ask twice, and when nothing was ever created', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/k-3' });
    await h.waitFor('worktree.ready');
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/k-3' });
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/k-3' });
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/never-made' });
    for (let end = Date.now() + 45_000; h.seen.filter((e) => e.type === 'worktree.cleaned').length < 3 && Date.now() < end; ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(h.seen.filter((e) => e.type === 'worktree.cleaned')).toHaveLength(3);
    expect(h.seen.some((e) => e.type === 'worktree.cleanup.failed')).toBe(false);
  });

  it('only ever removes the job\'s own worktree and never the base branch', async () => {
    const h = await setup();
    const elsewhere = join(h.root, 'precious');
    mkdirSync(elsewhere);
    writeFileSync(join(elsewhere, 'f.txt'), 'x\n');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/k-4' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    // A request cannot point the cleanup at another path, and cannot name main.
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'main', cwd: elsewhere });
    await h.waitFor('worktree.cleaned');
    expect(existsSync(join(elsewhere, 'f.txt'))).toBe(true);
    expect(existsSync(cwd)).toBe(false); // the job's own worktree went
    expect(git(h.repo, 'branch', '--list', 'main')).not.toBe('');
    expect(git(h.repo, 'branch', '--list', 'bulig/k-4')).not.toBe(''); // a different branch name was asked for, so it stays
  });
});

describe('worktree.reset.requested', () => {
  it('puts the job worktree back to its last commit and removes new files', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/r-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'kept.txt'), 'committed work\n');
    h.fire('commit.requested', { cwd, message: 'checkpoint', scope: SCOPE_TXT });
    await h.waitFor('commit.done');
    // What a cut-off stage leaves: an edited tracked file, a staged new file, an untracked file and folder.
    writeFileSync(join(cwd, 'kept.txt'), 'half written\n');
    writeFileSync(join(cwd, 'a.txt'), 'changed\n');
    writeFileSync(join(cwd, 'staged.txt'), 's\n');
    git(cwd, 'add', 'staged.txt');
    writeFileSync(join(cwd, 'stray.txt'), 'x\n');
    mkdirSync(join(cwd, 'newdir'));
    writeFileSync(join(cwd, 'newdir', 'f.txt'), 'x\n');

    h.fire('worktree.reset.requested', { cwd });
    await h.waitFor('worktree.reset.done');
    expect(readFileSync(join(cwd, 'kept.txt'), 'utf8')).toBe('committed work\n');
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('one\n');
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(cwd, 'stray.txt'))).toBe(false);
    expect(existsSync(join(cwd, 'newdir'))).toBe(false);
  });

  it('touches nothing but the job worktree: not the main checkout, not a lookalike folder, not a subfolder', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/r-2' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    // Work the main checkout has that must survive.
    writeFileSync(join(h.repo, 'a.txt'), 'my own edit\n');
    writeFileSync(join(h.repo, 'mine.txt'), 'untracked and precious\n');
    // A folder that has the right name but is not a git worktree: git would act on the main repo from there.
    const lookalike = join(h.repo, '.worktrees', h.job.id + '-x');
    mkdirSync(lookalike);
    const disguised = join(h.repo, '.worktrees');

    const tries = [h.repo, join(cwd, 'sub'), lookalike, disguised, join(h.root, 'elsewhere')];
    mkdirSync(join(cwd, 'sub'));
    mkdirSync(join(h.root, 'elsewhere'));
    for (const t of tries) {
      h.seen.length = 0;
      h.fire('worktree.reset.requested', { cwd: t });
      const failed = await h.waitFor('worktree.reset.failed');
      expect((failed.payload as { error: string }).error, t).toMatch(/refusing|gone/);
    }
    // Same name as the job, same parent folder name, but a plain directory inside the main repo.
    const plain = join(h.root, 'fake', '.worktrees', h.job.id);
    mkdirSync(plain, { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: join(h.root, 'fake') });
    writeFileSync(join(h.root, 'fake', 'precious.txt'), 'x\n');
    h.seen.length = 0;
    h.fire('worktree.reset.requested', { cwd: plain });
    await h.waitFor('worktree.reset.failed');

    expect(readFileSync(join(h.repo, 'a.txt'), 'utf8')).toBe('my own edit\n');
    expect(readFileSync(join(h.repo, 'mine.txt'), 'utf8')).toBe('untracked and precious\n');
    expect(existsSync(join(h.root, 'fake', 'precious.txt'))).toBe(true);
    expect(existsSync(join(cwd, 'sub'))).toBe(true);
  });
});

describe('commit.requested', () => {
  it('commits what the stages left, reports the commit and where the branch left main', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/c-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'c.txt'), 'c\n');
    h.fire('commit.requested', { cwd, message: 'Do the thing', scope: SCOPE_TXT });
    const done = (await h.waitFor('commit.done')).payload as { sha: string; base: string };
    expect(done.sha).toBe(git(cwd, 'rev-parse', 'HEAD'));
    expect(done.base).toBe(git(h.repo, 'rev-parse', 'main'));
    expect(git(cwd, 'log', '-1', '--format=%s')).toBe('Do the thing');
    expect(git(cwd, 'status', '--porcelain')).toBe('');
  });

  it('signs the commit with the configured author, not git\'s own identity', async () => {
    const h = await setup({ authorName: 'Bulig Bot', authorEmail: '1+buligbot@users.noreply.github.com' });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/c-id' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'c.txt'), 'c\n');
    h.fire('commit.requested', { cwd, message: 'signed', scope: SCOPE_TXT });
    await h.waitFor('commit.done');
    expect(git(cwd, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe(
      'Bulig Bot <1+buligbot@users.noreply.github.com>|Bulig Bot <1+buligbot@users.noreply.github.com>',
    );
  });

  it('is safe to ask twice: a clean tree gives the same commit and makes no new one', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/c-2' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'c.txt'), 'c\n');
    h.fire('commit.requested', { cwd, message: 'once', scope: SCOPE_TXT });
    const first = (await h.waitFor('commit.done')).payload as { sha: string };
    h.seen.length = 0;
    h.fire('commit.requested', { cwd, message: 'twice', scope: SCOPE_TXT });
    const second = (await h.waitFor('commit.done')).payload as { sha: string };
    expect(second.sha).toBe(first.sha);
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('1');
  });

  it('makes one commit per stage attempt: a second request for the same attempt gets the first commit back, even with new changes on disk', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/c-3' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'c.txt'), 'c\n');
    h.fire('commit.requested', { cwd, message: 'build', scope: SCOPE_TXT, stageId: 'attempt-1' });
    const first = (await h.waitFor('commit.done')).payload as { sha: string };
    expect(git(cwd, 'log', '-1', '--format=%B')).toContain('Bulig-Stage: attempt-1');
    h.seen.length = 0;
    // The request comes again (a restart, a repeated event) and the tree has changed in between.
    writeFileSync(join(cwd, 'later.txt'), 'later\n');
    h.fire('commit.requested', { cwd, message: 'build', scope: SCOPE_TXT, stageId: 'attempt-1' });
    const second = (await h.waitFor('commit.done')).payload as { sha: string };
    expect(second.sha).toBe(first.sha);
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('1');
    expect(git(cwd, 'status', '--porcelain')).toContain('later.txt'); // left alone, not swept into a second commit
  });

  it('returns the attempt\'s own commit, not the newest one, when a later attempt has committed since', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/c-4' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'one.txt'), '1\n');
    h.fire('commit.requested', { cwd, message: 'build', scope: SCOPE_TXT, stageId: 'attempt-1' });
    const one = (await h.waitFor('commit.done')).payload as { sha: string };
    h.seen.length = 0;
    writeFileSync(join(cwd, 'two.txt'), '2\n');
    h.fire('commit.requested', { cwd, message: 'test', scope: SCOPE_TXT, stageId: 'attempt-2' });
    const two = (await h.waitFor('commit.done')).payload as { sha: string };
    expect(two.sha).not.toBe(one.sha);
    h.seen.length = 0;
    h.fire('commit.requested', { cwd, message: 'build', scope: SCOPE_TXT, stageId: 'attempt-1' });
    expect(((await h.waitFor('commit.done')).payload as { sha: string }).sha).toBe(one.sha);
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('2');
  });

  it('refuses a stage id that is not a plain id', async () => {
    const h = await setup();
    h.fire('commit.requested', { cwd: h.repo, message: 'x', scope: SCOPE_TXT, stageId: 'a\n\nSigned-off-by: someone' });
    expect(((await h.waitFor('commit.failed')).payload as { error: string }).error).toMatch(/stageId/);
  });

  it('emits commit.failed when the directory is not a repo', async () => {
    const h = await setup();
    h.fire('commit.requested', { cwd: h.root, message: 'x', scope: SCOPE_TXT });
    const failed = await h.waitFor('commit.failed');
    expect((failed.payload as { error: string }).error).toMatch(/git/);
  });
});

describe('worktree.requested', () => {
  it('adds a worktree on a new branch under .worktrees/<jobId> and says where', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-1' });
    const ready = (await h.waitFor('worktree.ready')).payload as { cwd: string; branch: string };
    expect(ready.cwd).toBe(join(h.repo, '.worktrees', h.job.id));
    expect(ready.branch).toBe('bulig/x-1');
    expect(git(ready.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('bulig/x-1');
    // The repo's own status does not show the worktree folder.
    expect(git(h.repo, 'status', '--porcelain')).toBe('');
  });

  it('is safe to ask twice for the same job', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/again' });
    await h.waitFor('worktree.ready');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/again' });
    // Poll instead of sleeping a fixed time: a loaded machine can take longer than that.
    for (let end = Date.now() + 45_000; h.seen.filter((e) => e.type === 'worktree.ready').length < 2 && Date.now() < end; ) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(h.seen.filter((e) => e.type === 'worktree.ready')).toHaveLength(2);
    expect(h.seen.some((e) => e.type === 'worktree.failed')).toBe(false);
  });

  it('emits worktree.failed when the branch already exists', async () => {
    const h = await setup();
    git(h.repo, 'branch', 'bulig/dup');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/dup' });
    const failed = await h.waitFor('worktree.failed');
    expect((failed.payload as { error: string }).error).toMatch(/git worktree add failed/);
  });
});

describe('pr.requested', () => {
  it('commits leftovers, pushes, opens the PR and reports number and head sha', async () => {
    const h = await setup();
    const pr = await openPr(h);
    expect(pr.url).toBe('https://github.com/example/repo/pull/7');
    expect(pr.number).toBe(7);
    // The head sha is the pushed commit, and the file went in.
    expect(git(h.origin, 'rev-parse', 'bulig/x-1')).toBe(pr.headSha);
    expect(git(h.origin, 'show', 'bulig/x-1:new.txt')).toBe('hello');
    expect(git(h.origin, 'log', '-1', '--format=%s', 'bulig/x-1')).toBe('Add new.txt');
    const create = h.calls().find((c) => c.args[1] === 'create')!;
    expect(create.args).toEqual(expect.arrayContaining(['--title', 'Add new.txt', '--head', 'bulig/x-1']));
  });

  it('reports what the reviewed commit changes beyond the approved list, a commit the stage made itself included (ADR 0029)', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-7' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    // An edit stage can run git commit, so these never pass the commit step's check, which reads only what is uncommitted.
    mkdirSync(join(cwd, 'kept'));
    writeFileSync(join(cwd, 'kept', 'result.log'), 'x\n');
    writeFileSync(join(cwd, 'hidden.sh'), 'x\n');
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-m', 'by the stage');
    writeFileSync(join(cwd, 'new.txt'), 'hello\n');
    h.fire('commit.requested', { cwd, message: 'Add new.txt', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    // The base moves on after the branch was cut: its files are not the job's.
    writeFileSync(join(h.repo, 'later.md'), 'y\n');
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'later on main');
    git(h.repo, 'push', 'origin', 'main');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-7', title: 'T', body: '', expectSha: sha, scope: SCOPE_TXT, scopeAllow: ['kept/**'] });
    expect((await h.waitFor('pr.opened')).payload).toMatchObject({ scopeCheck: { outside: ['hidden.sh'], outsideCount: 1, allowed: 1 } });
  });

  it('reports a file whose commit the stage hid with info/grafts (ADR 0029)', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-9' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const base = git(cwd, 'rev-parse', 'HEAD');
    const commit = (file: string) => {
      writeFileSync(join(cwd, file), 'x\n');
      git(cwd, 'add', '-A');
      git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-m', file);
      return git(cwd, 'rev-parse', 'HEAD');
    };
    const evil = commit('evil.sh');
    const sha = commit('new.txt');
    // The base's parent is now the bad commit, which has none itself (a loop would make git's answer depend on commit times), so the two sides seem to part there and only new.txt is left to compare.
    const info = join(git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'info');
    mkdirSync(info, { recursive: true });
    writeFileSync(join(info, 'grafts'), `${base} ${evil}\n${evil}\n`);
    expect(git(cwd, 'diff', '--name-only', `${base}...${sha}`)).toBe('new.txt');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-9', title: 'T', body: '', expectSha: sha, scope: SCOPE_TXT });
    expect((await h.waitFor('pr.opened')).payload).toMatchObject({ scopeCheck: { outside: ['evil.sh'], outsideCount: 1, allowed: 0 } });
  });

  it('reads the change from origin, so an object the stage rewrote in the job repository hides nothing (ADR 0029)', async () => {
    const h = await setup();
    writeFileSync(join(h.repo, 'kept.txt'), 'x\n');
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'a second file on main');
    git(h.repo, 'push', 'origin', 'main');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-10' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const base = git(cwd, 'rev-parse', 'HEAD');
    // The stage deletes a file nobody approved, then writes its own tree over the base's: to git in this folder the two are the same.
    git(cwd, 'rm', '-q', 'a.txt');
    git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-m', 'by the stage');
    const sha = git(cwd, 'rev-parse', 'HEAD');
    const objects = git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', 'objects');
    const fileOf = (rev: string) => git(cwd, 'rev-parse', rev).replace(/^(..)/, `${objects}/$1/`);
    const theirs = fileOf(`${base}^{tree}`);
    chmodSync(theirs, 0o644);
    writeFileSync(theirs, readFileSync(fileOf(`${sha}^{tree}`)));
    expect(git(cwd, 'diff', '--name-only', `${base}...${sha}`)).toBe('');
    // A temp folder of its own, so what the report leaves behind can be counted.
    const scratch = join(h.root, 'scratch');
    mkdirSync(scratch);
    vi.stubEnv('TMPDIR', scratch);
    try {
      h.fire('pr.requested', { cwd, branch: 'bulig/x-10', title: 'T', body: '', expectSha: sha, scope: ['kept.txt'] });
      const { scopeCheck } = (await h.waitFor('pr.opened')).payload as { scopeCheck: unknown };
      expect(scopeCheck).toMatchObject({ outside: ['a.txt'], outsideCount: 1 });
      expect(readdirSync(scratch)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(git(h.origin, 'diff', '--name-only', `${base}...${sha}`)).toBe('a.txt');
  });

  /** Main took in two lines of work, and a stage's own merge of the same two holds a.txt as it was before the fix on main: two merge bases. */
  const twoBases = (h: Awaited<ReturnType<typeof setup>>): string => {
    // Each commit a year after the one before: git compares with the newest merge base.
    const at = (year: number) => vi.stubEnv('GIT_COMMITTER_DATE', `${year}-01-01T00:00:00Z`);
    try {
      // Main took in two lines of work: one fixed a.txt, the newer one still holds it as it was.
      at(2030);
      git(h.repo, 'checkout', '-q', '-b', 'side');
      writeFileSync(join(h.repo, 'a.txt'), 'the fix\n');
      git(h.repo, 'commit', '-q', '-am', 'fix a.txt');
      const fixed = git(h.repo, 'rev-parse', 'HEAD');
      at(2031);
      git(h.repo, 'checkout', '-q', 'main');
      git(h.repo, 'commit', '-q', '--allow-empty', '-m', 'other work');
      const other = git(h.repo, 'rev-parse', 'HEAD');
      at(2032);
      git(h.repo, 'merge', '-q', '--no-ff', '-m', 'merge the fix', 'side');
      git(h.repo, 'push', '-q', 'origin', 'main');
      // The stage makes its own merge of the same two, with a.txt as it was before the fix.
      return git(h.repo, 'commit-tree', `${other}^{tree}`, '-p', other, '-p', fixed, '-m', 'by the stage');
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it('claims nothing when the stage gave the PR two merge bases, which can hide a file put back to an older version (ADR 0029)', async () => {
    const h = await setup();
    const sha = twoBases(h);
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-12' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const base = git(cwd, 'rev-parse', 'HEAD');
    git(cwd, 'reset', '-q', '--hard', sha);
    expect(git(cwd, 'diff', '--name-only', base, sha)).toBe('a.txt');
    expect(git(cwd, 'diff', '--name-only', `${base}...${sha}`)).toBe('');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-12', title: 'T', body: '', expectSha: sha, scope: ['new.txt'] });
    expect((await h.waitFor('pr.opened')).payload).not.toHaveProperty('scopeCheck');
  });

  it('refuses to commit when the branch and its base have two merge bases, so the reviewer never gets a diff that can leave a change out', async () => {
    const h = await setup();
    const sha = twoBases(h);
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-13' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    git(cwd, 'reset', '-q', '--hard', sha);
    writeFileSync(join(cwd, 'new.txt'), 'x\n');
    h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
    expect((await h.waitFor('commit.failed')).payload).toMatchObject({ error: expect.stringContaining('more than one merge base') });
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(cwd, 'status', '--porcelain')).toBe('?? new.txt');
  });

  for (const [ref, config] of [['refs/remotes/origin/main', {}], ['refs/tags/origin/HEAD', {}], ['refs/tags/origin/main', { baseBranch: 'main' }]] as const) {
    it(`gives the reviewer the base the remote holds, not one a stage wrote to ${ref}`, async () => {
      const h = await setup(config);
      h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-14' });
      const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
      const base = git(cwd, 'rev-parse', 'HEAD');
      writeFileSync(join(cwd, 'own.txt'), 'by the stage\n');
      git(cwd, 'add', '-A');
      git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-q', '-m', 'by the stage');
      git(cwd, 'update-ref', ref, 'HEAD');
      writeFileSync(join(cwd, 'new.txt'), 'x\n');
      h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
      const done = (await h.waitFor('commit.done')).payload as { sha: string; base: string };
      expect(done.base).toBe(base);
      expect(git(cwd, 'diff', '--name-only', done.base, done.sha).split('\n')).toEqual(['new.txt', 'own.txt']);
    });
  }

  it('works out the base from the commit it made: a merge the stage left half done does not hide what it put back', async () => {
    const h = await setup();
    const before = git(h.repo, 'rev-parse', 'main');
    writeFileSync(join(h.repo, 'a.txt'), 'the fix\n');
    git(h.repo, 'commit', '-q', '-am', 'fix a.txt');
    git(h.repo, 'push', '-q', 'origin', 'main');
    const tip = git(h.repo, 'rev-parse', 'main');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-16' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    git(cwd, 'reset', '-q', '--hard', before);
    git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'merge', '-q', '--no-commit', '--no-ff', '-s', 'ours', tip);
    writeFileSync(join(cwd, 'new.txt'), 'x\n');
    h.fire('commit.requested', { cwd, message: 'm', scope: ['new.txt'] });
    const done = (await h.waitFor('commit.done')).payload as { sha: string; base: string };
    expect(done.base).toBe(tip);
    expect(git(cwd, 'diff', '--name-only', done.base, done.sha).split('\n')).toEqual(['a.txt', 'new.txt']);
  });

  it('reads the base for two jobs in one repository at the same time, after main moved', async () => {
    const h = await setup({ retryDelayMs: 0 });
    const cwds: string[] = [];
    for (const n of [1, 2]) {
      const job = await h.k.jobs.create({ repo: h.repo, title: `t${n}` });
      h.fire('worktree.requested', { repoPath: h.repo, branch: `bulig/two-${n}` }, job.id);
      cwds.push(((await h.waitFor('worktree.ready', n)).payload as { cwd: string }).cwd);
    }
    const other = join(h.root, 'other');
    execFileSync('git', ['clone', '-q', h.origin, other], { stdio: 'ignore' });
    for (let round = 1; round <= 3; round++) {
      git(other, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-q', '--allow-empty', '-m', 'main moved');
      git(other, 'push', '-q', 'origin', 'main');
      for (const cwd of cwds) {
        writeFileSync(join(cwd, `r${round}.txt`), 'x\n');
        h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
      }
      await until(() => h.seen.filter((e) => e.type === 'commit.done' || e.type === 'commit.failed').length === round * 2);
    }
    expect(h.seen.filter((e) => e.type === 'commit.failed').map((e) => e.payload)).toEqual([]);
  });

  it('keeps trying for the base longer than other calls do, and reads the files only after that wait', async () => {
    const wrap = mkdtempSync(join(tmpdir(), 'bulig-wrap-'));
    dirs.push(wrap);
    const bin = join(wrap, 'git-wrapper.sh');
    const count = join(wrap, 'count');
    const late = join(wrap, 'late.sh');
    // Once `count` is there, the remote cannot be reached four times, and the work changes during that wait.
    writeFileSync(
      bin,
      `#!/bin/sh
case " $* " in *" ls-remote "*)
  n=$(cat "${count}" 2>/dev/null || echo 4)
  if [ "$n" -lt 4 ]; then
    echo $((n + 1)) > "${count}"; sh "${late}"
    echo "fatal: unable to access 'https://x/': Failed to connect to x port 443 after 2 ms: Couldn't connect to server" >&2
    exit 128
  fi;;
esac
exec git "$@"
`,
    );
    chmodSync(bin, 0o755);
    const h = await setup({ gitBin: bin, tries: 1, retryDelayMs: 0, canaries: ['late-canary-value'] });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-17' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'new.txt'), 'early\n');
    writeFileSync(late, `echo late-canary-value > "${join(cwd, 'new.txt')}"\n`);
    writeFileSync(count, '0');
    h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
    // Refused for what the file held after the wait, so the wait was ridden out and the screen came after it.
    expect((await h.waitFor('commit.failed')).payload).toMatchObject({ screen: { refused: true, kinds: ['canary'] } });
    expect(readFileSync(count, 'utf8').trim()).toBe('4');
  });

  it('commits nothing when the base cannot be read from the remote', async () => {
    const h = await setup({ retryDelayMs: 0 });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-15' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const before = git(cwd, 'rev-parse', 'HEAD');
    renameSync(h.origin, `${h.origin}.gone`);
    writeFileSync(join(cwd, 'new.txt'), 'x\n');
    h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
    expect((await h.waitFor('commit.failed')).payload).toMatchObject({ error: expect.stringContaining('git ls-remote failed') });
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(cwd, 'status', '--porcelain')).toBe('?? new.txt');
  });

  it('reports a symlink or a submodule link the stage committed, inside the approved list too (ADR 0029)', async () => {
    const h = await setup();
    // A link the base already holds: removing it inside the approved list is an ordinary change.
    symlinkSync('a.txt', join(h.repo, 'old-link.txt'));
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'a link on main');
    git(h.repo, 'push', 'origin', 'main');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-8' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    rmSync(join(cwd, 'old-link.txt'));
    symlinkSync('/etc/hosts', join(cwd, 'link.txt'));
    symlinkSync('a.txt', join(cwd, 'kept link.txt'));
    writeFileSync(join(cwd, 'with space.txt'), 'x\n');
    writeFileSync(join(cwd, 'two\nlines.md'), 'x\n');
    writeFileSync(join(cwd, 'also spaced.md'), 'x\n');
    git(cwd, 'add', '-A');
    mkdirSync(join(cwd, 'sub.txt'));
    git(cwd, 'update-index', '--add', '--cacheinfo', `160000,${git(cwd, 'rev-parse', 'HEAD')},sub.txt`);
    git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-m', 'by the stage');
    const sha = git(cwd, 'rev-parse', 'HEAD');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-8', title: 'T', body: '', expectSha: sha, scope: SCOPE_TXT, scopeAllow: ['kept *'] });
    const { scopeCheck } = (await h.waitFor('pr.opened')).payload as { scopeCheck: { outside: string[]; outsideCount: number; allowed: number } };
    expect([...scopeCheck.outside].sort()).toEqual(['also spaced.md', 'kept link.txt', 'link.txt', 'sub.txt', 'two\nlines.md']);
    expect(scopeCheck).toMatchObject({ outsideCount: 5, allowed: 0 });
  });

  it('names a file approved by its exact name that the stage turned into a symlink (ADR 0029)', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-6' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    rmSync(join(cwd, 'a.txt'));
    symlinkSync('/etc/hosts', join(cwd, 'a.txt'));
    git(cwd, 'add', '-A');
    git(cwd, '-c', 'user.email=a@example.test', '-c', 'user.name=a', 'commit', '-m', 'by the stage');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-6', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD'), scope: ['a.txt'] });
    expect((await h.waitFor('pr.opened')).payload).toMatchObject({ scopeCheck: { outside: ['a.txt'], outsideCount: 1, allowed: 0 } });
  });

  it('opens the PR and claims nothing about its files when they cannot be read from origin (ADR 0029)', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-11' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'new.txt'), 'hello\n');
    h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    vi.stubEnv('TMPDIR', join(h.root, 'not-there')); // so the new repository cannot be made
    try {
      h.fire('pr.requested', { cwd, branch: 'bulig/x-11', title: 'T', body: '', expectSha: sha, scope: SCOPE_TXT });
      expect((await h.waitFor('pr.opened')).payload).not.toHaveProperty('scopeCheck');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('opens the PR with no report when the request carries no list, or one it cannot read', async () => {
    for (const extra of [{}, { scope: [] }, { scope: ['/etc/passwd'] }]) {
      const h = await setup();
      h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-1' });
      const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
      writeFileSync(join(cwd, 'new.txt'), 'hello\n');
      h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
      const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
      h.fire('pr.requested', { cwd, branch: 'bulig/x-1', title: 'T', body: '', expectSha: sha, ...extra });
      expect((await h.waitFor('pr.opened')).payload).not.toHaveProperty('scopeCheck');
    }
  });

  it('opens a draft when asked, and a normal PR where the repository has no drafts (ADR 0023)', async () => {
    for (const noDrafts of [false, true]) {
      const h = await setup();
      h.setState({ noDrafts });
      h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-9' });
      const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
      writeFileSync(join(cwd, 'r.txt'), 'unfinished\n');
      h.fire('commit.requested', { cwd, message: 'work', scope: SCOPE_TXT });
      const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
      h.fire('pr.requested', { cwd, branch: 'bulig/x-9', title: '[not ready] T', body: 'why', expectSha: sha, draft: true });
      expect((await h.waitFor('pr.opened')).payload).toMatchObject({ number: 7, headSha: sha, draft: true });
      const creates = h.calls().filter((c) => c.args[1] === 'create').map((c) => c.args.includes('--draft'));
      expect(creates).toEqual(noDrafts ? [true, false] : [true]);
    }
  });

  it('refuses to open the PR when HEAD is not the commit that was reviewed', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-4' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'r.txt'), 'reviewed\n');
    h.fire('commit.requested', { cwd, message: 'work', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    // Something commits again after the review.
    writeFileSync(join(cwd, 'sneaky.txt'), 'late change\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', 'late');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-4', title: 'T', body: '', expectSha: sha });
    const failed = await h.waitFor('pr.failed');
    expect((failed.payload as { error: string }).error).toMatch(/HEAD is [0-9a-f]{7} but the reviewed commit is [0-9a-f]{7}/);
    expect(h.seen.some((e) => e.type === 'pr.opened')).toBe(false);
    expect(h.calls().some((c) => c.args[1] === 'create')).toBe(false);
    expect(git(h.origin, 'branch', '--list', 'bulig/x-4')).toBe('');
  });

  it('refuses to open the PR when files changed after the review and were never committed', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-5' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'r.txt'), 'reviewed\n');
    h.fire('commit.requested', { cwd, message: 'work', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    writeFileSync(join(cwd, 'r.txt'), 'edited after review\n');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-5', title: 'T', body: '', expectSha: sha });
    const failed = await h.waitFor('pr.failed');
    expect((failed.payload as { error: string }).error).toMatch(/never committed or reviewed/);
    expect(h.seen.some((e) => e.type === 'pr.opened')).toBe(false);
    expect(git(h.origin, 'branch', '--list', 'bulig/x-5')).toBe('');
  });

  it('refuses a PR request that names no reviewed commit', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-6' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    h.fire('pr.requested', { cwd, branch: 'bulig/x-6', title: 'T', body: '' });
    const failed = await h.waitFor('pr.failed');
    expect((failed.payload as { error: string }).error).toMatch(/expectSha/);
  });

  it('does not make an empty commit when the work is already committed', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-2' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'b.txt'), 'b\n');
    git(cwd, 'add', '-A');
    git(cwd, 'commit', '-m', 'claude made this');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-2', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD') });
    await h.waitFor('pr.opened');
    expect(git(h.origin, 'log', '--format=%s', 'main..bulig/x-2')).toBe('claude made this');
  });

  it('emits pr.failed when the remote cannot be read (the base is asked of it before any push)', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-3' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    git(cwd, 'remote', 'set-url', 'origin', join(h.root, 'missing.git'));
    h.fire('pr.requested', { cwd, branch: 'bulig/x-3', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD') });
    const failed = await h.waitFor('pr.failed');
    expect((failed.payload as { error: string }).error).toMatch(/git (ls-remote|fetch) failed/); // the base is read from the remote first, so a dead remote stops it there, before any push
  });
});

describe('merge.requested', () => {
  it('merges when the head matches and checks pass, then removes the worktree', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const merged = await h.waitFor('pr.merged');
    expect(merged.payload).toEqual({ number: 7, mergeSha: 'c'.repeat(40), base: 'main' });
    expect(h.calls().some((c) => c.args[1] === 'merge' && c.args.includes('--squash') && c.args.includes('--delete-branch'))).toBe(true);
    expect(existsSync(pr.cwd)).toBe(false);
    expect(git(h.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(h.repo, 'branch', '--list', 'bulig/x-1')).toBe('');
  });

  it('pins the merge to the approved commit', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    const merge = h.calls().find((c) => c.args[1] === 'merge')!;
    const at = merge.args.indexOf('--match-head-commit');
    expect(at).toBeGreaterThan(-1);
    expect(merge.args[at + 1]).toBe(pr.headSha);
  });

  it('fails closed when a push lands between the head check and the merge', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    // The pre-merge view still shows the approved head; by the time gh merges, the branch has moved.
    h.setState({ log: join(h.root, 'gh.log'), mergeHead: 'e'.repeat(40) });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toMatch(/gh pr merge failed.*Head branch was modified/s);
    expect(h.seen.some((e) => e.type === 'pr.merged')).toBe(false);
    expect(existsSync(pr.cwd)).toBe(true);
  });

  it('gives up (no re-ask) when the PR head moved since approval', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }], headRefOid: 'f'.repeat(40) });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/head moved/);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(existsSync(pr.cwd)).toBe(true);
  });

  it('reads checks the way gh 2.45 can, never with gh pr checks --json', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(1);
    expect(h.calls().some((c) => c.args[1] === 'checks')).toBe(false);
  });

  it('reads the checks of the approved commit itself, paginated, and the statuses too', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    const api = h.calls().filter((c) => c.args[0] === 'api');
    expect(api.map((c) => c.args)).toEqual([
      ['api', '--paginate', `repos/{owner}/{repo}/commits/${pr.headSha}/check-runs?filter=latest&per_page=100`, '--jq', '[.total_count, [.check_runs[] | {name, status, conclusion, details_url}]]'],
      ['api', '--paginate', `repos/{owner}/{repo}/commits/${pr.headSha}/status?per_page=100`, '--jq', '[.total_count, [.statuses[] | {context, state, target_url}]]'],
    ]);
  });

  it('judges commit statuses: fails on the failing one and names it', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({
      log: join(h.root, 'gh.log'),
      checks: [{ name: 'verify', bucket: 'pass' }],
      statuses: [
        { context: 'pull-kubernetes-linter-hints', state: 'failure', target_url: 'https://prow.k8s.io/view/1' },
        { context: 'pull-kubernetes-e2e-gce', state: 'pending', target_url: 'https://prow.k8s.io/view/2' },
      ],
    });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect(failed.payload).toEqual({
      reason: 'checks failing: pull-kubernetes-linter-hints. Fix the failing check, then run the job again.',
      checks: [{ name: 'pull-kubernetes-linter-hints', link: 'https://prow.k8s.io/view/1' }],
    });
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('does not merge when a pull_request run failed and a later push run of the same check passed', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({
      log: join(h.root, 'gh.log'),
      runs: [
        { name: 'verify', status: 'completed', conclusion: 'failure', details_url: 'https://example.test/pr-run', started_at: '2026-10-21T10:00:00Z', check_suite: { id: 1 } },
        { name: 'verify', status: 'completed', conclusion: 'success', details_url: 'https://example.test/push-run', started_at: '2026-10-21T11:00:00Z', check_suite: { id: 2 } },
      ],
    });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toBe('checks failing: verify. Fix the failing check, then run the job again.');
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('reads every page: 150 check runs over two pages, and judges the one failure on the second page', async () => {
    const h = await setup();
    const pr = await openPr(h);
    const runs = Array.from({ length: 150 }, (_, i) => ({ name: `job-${i}`, status: 'completed', conclusion: i === 140 ? 'failure' : 'success', details_url: null }));
    h.setState({ log: join(h.root, 'gh.log'), runs });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toBe('checks failing: job-140. Fix the failing check, then run the job again.');
  });

  it('refuses the merge when a page of check runs is missing (fewer rows than total_count), even if all it read passed', async () => {
    const h = await setup();
    const pr = await openPr(h);
    const runs = Array.from({ length: 150 }, (_, i) => ({ name: `job-${i}`, status: 'completed', conclusion: i === 140 ? 'failure' : 'success', details_url: null }));
    h.setState({ log: join(h.root, 'gh.log'), runs, dropPage: 1 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toBe(
      `checks read incomplete, not merging: GitHub reported 150 check runs for ${pr.headSha.slice(0, 7)} but only 100 were read`,
    );
    expect(h.seen.some((e) => e.type === 'merge.failed')).toBe(false);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('refuses the merge when total_count says there are check runs but none came back', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), runs: [], runsTotal: 3 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toMatch(/GitHub reported 3 check runs .* but only 0 were read/);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('fails on a workflow that never started (startup_failure) instead of waiting for it', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), runs: [{ name: 'ci', status: 'completed', conclusion: 'startup_failure', details_url: 'https://example.test/runs/5' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect(failed.payload).toEqual({ reason: 'checks failing: ci. Fix the failing check, then run the job again.', checks: [{ name: 'ci', link: 'https://example.test/runs/5' }] });
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(1);
  });

  it('refuses an approved head that is not a full commit SHA before it reaches a URL', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }], headRefOid: '../../x' });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: '../../x' });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/not a full commit SHA/);
    expect(h.calls().some((c) => c.args[0] === 'api' || c.args[1] === 'merge')).toBe(false);
  });

  it('fails for good on a failing check, names it, and never calls merge', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({
      log: join(h.root, 'gh.log'),
      checks: [{ name: 'Typecheck & build', bucket: 'fail', link: 'https://example.test/runs/9' }, { name: 'lint', bucket: 'pass' }],
    });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect(failed.payload).toEqual({
      reason: 'checks failing: Typecheck & build. Fix the failing check, then run the job again.',
      checks: [{ name: 'Typecheck & build', link: 'https://example.test/runs/9' }],
    });
    expect(h.seen.some((e) => e.type === 'merge.refused')).toBe(false);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('waits for pending checks and merges when they turn green, on the one approval', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 10_000 });
    const pr = await openPr(h);
    const pending = [{ name: 'ci', bucket: 'pending' }];
    h.setState({ log: join(h.root, 'gh.log'), checksSequence: [pending, pending, pending, [{ name: 'ci', bucket: 'pass' }]] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(4);
    expect(h.calls().filter((c) => c.args[1] === 'merge')).toHaveLength(1);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
  });

  it('waits for pending checks and fails with their names when they turn red', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 10_000 });
    const pr = await openPr(h);
    h.setState({
      log: join(h.root, 'gh.log'),
      checksSequence: [[{ name: 'unit', bucket: 'pending' }, { name: 'e2e', bucket: 'pending' }], [{ name: 'unit', bucket: 'fail' }, { name: 'e2e', bucket: 'fail' }]],
    });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/^checks failing: unit, e2e\. Fix the failing check, then run the job again\.$/);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('fails with a timeout message when checks stay pending past checksWaitMs', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 800 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
    const t0 = Date.now();
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/^checks still pending after 0 minutes: ci/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(790); // it really waited the whole time before giving up
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'merge.refused')).toBe(false);
  });

  it('stops waiting at once when the job is cancelled, and never calls merge', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 2);
    (await h.k.jobs.setStatus(h.job.id, 'cancelled'));
    await new Promise((r) => setTimeout(r, 150));
    const polls = h.calls().filter((c) => readsChecks(c)).length;
    await new Promise((r) => setTimeout(r, 200));
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(polls); // no more looking
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed' || e.type === 'pr.merged')).toBe(false);
  });

  it('does not merge if the job was cancelled just as the checks turned green', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] });
    (await h.k.jobs.setStatus(h.job.id, 'running'));
    (await h.k.jobs.setStatus(h.job.id, 'cancelled'));
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await new Promise((r) => setTimeout(r, 300));
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'pr.merged')).toBe(false);
  });

  it('does not merge when the job is cancelled during the last read of the checks', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    // gh answers green, but slowly, and does not stop when asked, so the answer still arrives after the cancel.
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }], checksDelayMs: 700, ignoreTerm: true });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.calls().some((c) => readsChecks(c)));
    (await h.k.jobs.setStatus(h.job.id, 'cancelled'));
    await new Promise((r) => setTimeout(r, 1500));
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'pr.merged' || e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
  });

  it('does not merge when the cancel is written but its announcement is still on its way to the log (slow store)', async () => {
    // Writing an event takes 700 ms. A cancel is written at once, but the announcement that wakes the merge up (and
    // aborts its wait) is not delivered until the event is in the log. gh answers green before that happens, so the
    // only thing that can stop the merge is the last look at the job, which has to wait for the cancel to finish.
    let slow = false;
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 }, undefined, {
      store: (inner) => slowStore(inner, { before: (m) => (slow && m === 'appendEvent' ? 700 : 0) }),
    });
    const pr = await openPr(h);
    const hold = join(h.root, 'hold');
    writeFileSync(hold, '');
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }], checksHold: hold });
    slow = true;
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.calls().some((c) => readsChecks(c)));
    const cancelling = h.k.jobs.setStatus(h.job.id, 'cancelled'); // queued now, so ahead of anything the merge asks for next
    rmSync(hold); // gh answers green with the cancel not yet announced
    await cancelling; // returns once the announcement is in the log, 700 ms on
    await new Promise((r) => setTimeout(r, 200));
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'pr.merged' || e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
  });

  it('says the merge did not happen, instead of going quiet, when the job cannot be read in time (store call late)', async () => {
    let stuck = false;
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 }, undefined, {
      // The first read after the merge is asked for answers after the deadline. Later reads are quick. The deadline is long enough
      // that the ordinary calls before it cannot miss it on a busy machine.
      store: (inner) => slowStore(inner, { before: (m) => (stuck && m === 'getJob' ? ((stuck = false), 2600) : 0) }),
      storeTimeoutMs: 2000,
      storeRetryMs: 0,
    });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }] });
    stuck = true;
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toMatch(/did not finish within 2000 ms/);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('kills a hung gh call after ghTimeoutMs, tries it again as a temporary failure, and then merges', async () => {
    const h = await setup({ ghTimeoutMs: 2500, tries: 3, retryDelayMs: 5 });
    const pr = await openPr(h);
    const pidFile = join(h.root, 'pids');
    h.setState({ log: join(h.root, 'gh.log'), pidFile, hangChecksFirst: 1, checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(2);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    expect(alive(pid)).toBe(false);
  });

  it('fails for good when gh keeps hanging', async () => {
    const h = await setup({ ghTimeoutMs: 2500, tries: 2, retryDelayMs: 5 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), pidFile: join(h.root, 'pids'), hangChecksFirst: 99 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/^could not read checks: timed out after 2500ms/);
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(2);
  });

  it('cancel ends a running gh call at once, instead of waiting for its timeout', async () => {
    const h = await setup({ ghTimeoutMs: 60_000 });
    const pr = await openPr(h);
    const pidFile = join(h.root, 'pids');
    h.setState({ log: join(h.root, 'gh.log'), pidFile, hangChecksFirst: 99 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, 'utf8').trim().split('\n')[0]);
    (await h.k.jobs.setStatus(h.job.id, 'cancelled'));
    await until(() => !alive(pid), 5000);
    await new Promise((r) => setTimeout(r, 100));
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed' || e.type === 'pr.merged')).toBe(false);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('stop ends a running gh call at once', async () => {
    const h = await setup({ ghTimeoutMs: 60_000 });
    const pr = await openPr(h);
    const pidFile = join(h.root, 'pids');
    h.setState({ log: join(h.root, 'gh.log'), pidFile, hangChecksFirst: 99 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => existsSync(pidFile));
    const pid = Number(readFileSync(pidFile, 'utf8').trim().split('\n')[0]);
    await h.k.stop();
    await until(() => !alive(pid), 5000);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed' || e.type === 'pr.merged')).toBe(false);
  });

  it('stops waiting when the plugin stops, and never calls merge', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 2);
    await h.k.stop();
    await new Promise((r) => setTimeout(r, 100));
    const polls = h.calls().filter((c) => readsChecks(c)).length;
    await new Promise((r) => setTimeout(r, 200));
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(polls);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
  });

  it('still retries a temporary failure to read checks, then merges', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checksErrorFirst: 2, checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(3);
  });

  const readsPr = (c: { args: string[] }) => c.args[1] === 'view' && c.args.includes('headRefOid,state,baseRefName');

  it('rides out a temporary failure to read the PR itself, so the merge card does not come back', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 2, checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.seen.some((e) => e.type === 'pr.merged' || e.type === 'merge.refused' || e.type === 'merge.failed'));
    expect(h.seen.filter((e) => e.type === 'merge.refused' || e.type === 'merge.failed').map((e) => e.payload)).toEqual([]);
    expect(h.calls().filter((c) => c.args[1] === 'merge')).toHaveLength(1);
  });

  it('refuses, to be asked again, when the PR still cannot be read after the tries, and does not repeat a lasting error', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 99 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    expect(((await h.waitFor('merge.refused')).payload as { reason: string }).reason).toMatch(/^gh pr view failed .*502/);
    expect(h.calls().filter(readsPr)).toHaveLength(3);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 99, viewError: 'HTTP 401: Bad credentials' });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    expect(((await h.waitFor('merge.refused', 2)).payload as { reason: string }).reason).toMatch(/401/);
    expect(h.calls().filter(readsPr)).toHaveLength(4);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('cancel ends the wait between two reads of the PR at once', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 99 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.calls().filter(readsPr).length === 1);
    await h.k.jobs.setStatus(h.job.id, 'cancelled');
    const stopped = Date.now();
    await h.k.stop();
    expect(Date.now() - stopped).toBeLessThan(3000);
    expect(h.calls().filter(readsPr)).toHaveLength(1);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed' || e.type === 'pr.merged')).toBe(false);
  });

  it('cancel ends the wait between retries at once, instead of sleeping out the delay', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checksErrorFirst: 99, checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await until(() => h.calls().filter((c) => readsChecks(c)).length === 1);
    (await h.k.jobs.setStatus(h.job.id, 'cancelled'));
    // Stopping waits for the running merge handler, so it only returns quickly if the 60s retry sleep was cut short.
    const stopped = Date.now();
    await h.k.stop();
    expect(Date.now() - stopped).toBeLessThan(3000);
    // No second try after the cancel, and nothing reported or merged.
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(1);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed' || e.type === 'pr.merged')).toBe(false);
  });

  it('fails for good when checks still cannot be read after the retries', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checksErrorFirst: 99, checks: [{ name: 'ci', bucket: 'pass' }] });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/^could not read checks: .*502/);
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(3);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('treats no checks as a permanent failure unless allowNoChecks is on', async () => {
    const strict = await setup();
    const a = await openPr(strict);
    strict.fire('merge.requested', { cwd: a.cwd, number: a.number, headSha: a.headSha });
    expect(((await strict.waitFor('merge.failed')).payload as { reason: string }).reason).toMatch(/no checks/);
    expect(strict.seen.some((e) => e.type === 'merge.refused')).toBe(false);

    const relaxed = await setup({ allowNoChecks: true });
    const b = await openPr(relaxed);
    relaxed.fire('merge.requested', { cwd: b.cwd, number: b.number, headSha: b.headSha });
    await relaxed.waitFor('pr.merged');
  });

  it('counts the PR as merged when gh merges but then fails to tidy up locally', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), mergeExit: 1, mergeAnyway: true, mergeError: "'main' is already checked out" });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(existsSync(pr.cwd)).toBe(false);
  });

  it('fails for good when the PR cannot be merged because of a conflict', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), mergeExit: 1, mergeError: 'merge conflict' });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/merge conflict/);
    expect(h.seen.some((e) => e.type === 'merge.refused')).toBe(false);
    expect(existsSync(pr.cwd)).toBe(true);
  });

  it('fails for good when branch protection wants a review or a required check', async () => {
    for (const msg of [
      'GraphQL: Repository rule violations found: base branch policy prohibits the merge',
      'X Pull request is not mergeable: the base branch policy prohibits the merge. Required reviews are missing.',
      'GraphQL: 2 of 2 required status checks are expected.',
      'At least 1 approving review is required by reviewers with write access.',
    ]) {
      const h = await setup({ allowNoChecks: true });
      const pr = await openPr(h);
      h.setState({ log: join(h.root, 'gh.log'), mergeExit: 1, mergeError: msg });
      h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
      const failed = await h.waitFor('merge.failed');
      expect((failed.payload as { reason: string }).reason).toContain(msg);
      expect(h.seen.some((e) => e.type === 'merge.refused')).toBe(false);
    }
  });

  it('refuses (may be asked again) when gh fails to merge for a reason that can pass by itself', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), mergeExit: 1, mergeError: 'GraphQL: GraphQL: Something went wrong while executing your query. Please try again.' });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toMatch(/Something went wrong/);
    expect(existsSync(pr.cwd)).toBe(true);
  });

  it('a merge that already landed at the approved commit counts as merged, without merging again', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), prState: 'MERGED' });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const merged = await h.waitFor('pr.merged');
    expect(merged.payload).toEqual({ number: 7, mergeSha: 'c'.repeat(40), base: 'main' });
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
    expect(existsSync(pr.cwd)).toBe(false);
    expect(git(h.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(git(h.repo, 'branch', '--list', 'bulig/x-1')).toBe('');
  });

  it('resumes a crash that happened after the merge and after the cleanup too', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    // The first attempt merged and tidied up, then the process died before it said so.
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(existsSync(pr.cwd)).toBe(false);
    h.seen.length = 0;
    h.setState({ log: join(h.root, 'gh.log'), prState: 'MERGED', headRefOid: pr.headSha });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha, branch: pr.branch });
    const again = await h.waitFor('pr.merged');
    expect(again.payload).toEqual({ number: 7, mergeSha: 'c'.repeat(40), base: 'main' });
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
  });

  it('a PR merged at some other commit than the approved one is a hard failure, not a retry', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), prState: 'MERGED', headRefOid: 'd'.repeat(40) });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/merged at ddddddd, not the approved/);
    expect(h.seen.some((e) => e.type === 'pr.merged' || e.type === 'merge.refused')).toBe(false);
  });

  it.each([
    ['exits 0 with "already merged"', {}],
    ['exits 1', { mergeExit: 1, mergeAnyway: true, mergeError: 'failed to delete local branch' }],
  ])('a hand merge at another commit just before the merge call is a hard failure when gh %s', async (_how, gh) => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ ...gh, handMergedAt: 'd'.repeat(40) });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/merged at ddddddd, not the approved/);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(true);
    expect(h.seen.some((e) => e.type === 'pr.merged' || e.type === 'merge.refused')).toBe(false);
    expect(existsSync(pr.cwd)).toBe(true);
  });

  it('a merge whose commit cannot be read back is asked again, and then counts without merging twice', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ viewErrorAfterMerge: true });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toMatch(/could not read back/);
    expect(h.seen.some((e) => e.type === 'pr.merged')).toBe(false);
    h.setState({ prState: 'MERGED', headRefOid: pr.headSha });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    await h.waitFor('pr.merged');
    expect(h.calls().filter((c) => c.args[1] === 'merge')).toHaveLength(1);
  });

  it('a merge gh calls done while the PR still reads open is asked again, and the worktree stays', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ mergeQueued: true });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const refused = await h.waitFor('merge.refused');
    expect((refused.payload as { reason: string }).reason).toMatch(/still reads OPEN/);
    expect(h.seen.some((e) => e.type === 'pr.merged' || e.type === 'merge.failed')).toBe(false);
    expect(existsSync(pr.cwd)).toBe(true);
  });

  it('a PR closed without merging fails the merge for good', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), prState: 'CLOSED' });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const failed = await h.waitFor('merge.failed');
    expect((failed.payload as { reason: string }).reason).toMatch(/PR #7 was closed without being merged/);
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'pr.merged')).toBe(false);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });
});

const FLAKY_GIT = fileURLToPath(new URL('./fixtures/flaky-git.mjs', import.meta.url));

/** Someone else lands a commit on origin's main, from a clone of their own. Returns the new tip. */
function landOnMain(h: { root: string; origin: string }, rel: string, text: string): string {
  const other = join(h.root, `other-${Math.random().toString(36).slice(2, 10)}`);
  execFileSync('git', ['clone', '-q', h.origin, other], { stdio: 'ignore' });
  git(other, 'config', 'user.email', 'other@example.com');
  git(other, 'config', 'user.name', 'Other');
  mkdirSync(join(other, rel, '..'), { recursive: true });
  writeFileSync(join(other, rel), text);
  git(other, 'add', '-A');
  git(other, 'commit', '-m', `land ${rel}`);
  git(other, 'push', '-q', 'origin', 'main');
  return git(other, 'rev-parse', 'HEAD');
}

/** A worktree with one committed job file (new.txt) in it. */
async function jobWithCommit(h: Awaited<ReturnType<typeof setup>>, branch = 'bulig/sync-1') {
  h.fire('worktree.requested', { repoPath: h.repo, branch });
  const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
  writeFileSync(join(cwd, 'new.txt'), 'hello\n');
  h.fire('commit.requested', { cwd, message: 'Add new.txt', scope: SCOPE_TXT });
  const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
  return { cwd, branch, sha };
}

describe('sync.requested', () => {
  it('does nothing when the latest base is already in the branch', async () => {
    const h = await setup();
    const { cwd, sha } = await jobWithCommit(h);
    h.fire('sync.requested', { cwd });
    const done = (await h.waitFor('sync.done')).payload as { merged: boolean; base: string; sha?: string };
    expect(done).toEqual({ merged: false, base: git(h.origin, 'rev-parse', 'main') });
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('fetches and merges a base that moved, with the plugin\'s commit identity, and says which commit it merged', async () => {
    const h = await setup({ authorName: 'Bulig Bot', authorEmail: 'bot@example.test' });
    const { cwd, sha } = await jobWithCommit(h);
    const tip = landOnMain(h, 'docs/other.md', 'from main\n');
    h.fire('sync.requested', { cwd });
    const done = (await h.waitFor('sync.done')).payload as { merged: boolean; base: string; sha: string };
    expect(done).toMatchObject({ merged: true, base: tip });
    expect(done.sha).toBe(git(cwd, 'rev-parse', 'HEAD'));
    expect(git(cwd, 'rev-list', '--parents', '-n', '1', 'HEAD').split(' ')).toEqual([done.sha, sha, tip]);
    expect(git(cwd, 'log', '-1', '--format=%an <%ae>|%cn <%ce>')).toBe('Bulig Bot <bot@example.test>|Bulig Bot <bot@example.test>');
    expect(git(cwd, 'log', '-1', '--format=%s')).toMatch(/^Merge origin\/\S+ \([0-9a-f]{7}\) into the job branch$/);
    expect(existsSync(join(cwd, 'docs', 'other.md'))).toBe(true);
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    // Asked again (a restart), it finds the base already in and makes no second merge.
    h.fire('sync.requested', { cwd });
    expect((await h.waitFor('sync.done', 2)).payload).toEqual({ merged: false, base: tip });
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(done.sha);
  });

  it('after a merge that brought in files outside the scope, the next commit still passes the scope guard and holds only the job\'s files; the reviewer diff and a worker patch see only the job\'s files too', async () => {
    const h = await setup();
    const { cwd } = await jobWithCommit(h);
    const tip = landOnMain(h, 'docs/other.md', 'from main\n');
    h.fire('sync.requested', { cwd });
    expect(((await h.waitFor('sync.done')).payload as { merged: boolean }).merged).toBe(true);

    writeFileSync(join(cwd, 'more.txt'), 'more\n');
    h.fire('commit.requested', { cwd, message: 'Add more.txt', scope: SCOPE_TXT, stageId: 'test-stage-1' });
    const done = (await h.waitFor('commit.done', 2)).payload as { sha: string; base: string; outOfScope?: string[] };
    expect(done.outOfScope).toBeUndefined();
    expect(h.seen.some((e) => e.type === 'commit.failed')).toBe(false);
    expect(git(cwd, 'diff-tree', '--no-commit-id', '--name-only', '-r', done.sha)).toBe('more.txt');
    // The base the reviewer diffs against is main's tip now, so the review sees the job's two files and nothing of main's.
    expect(done.base).toBe(tip);
    expect(git(cwd, 'diff', '--name-only', done.base, done.sha).split('\n')).toEqual(['more.txt', 'new.txt']);
    // A remote worker gets a patch against the same base.
    const base = await resolveBaseCommit(cwd);
    expect(base).toBe(tip);
    expect((await changedPathsSince(await pinGitDir(cwd), base)).paths.sort()).toEqual(['more.txt', 'new.txt']);
    // A repeated request for the same attempt reads its commit's own files, not the merge's.
    h.fire('commit.requested', { cwd, message: 'Add more.txt', scope: SCOPE_TXT, stageId: 'test-stage-1' });
    expect(((await h.waitFor('commit.done', 3)).payload as { sha: string }).sha).toBe(done.sha);
  });

  it('a conflict is aborted cleanly: it names the files, leaves no half-done merge, and the branch is where it was', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/sync-c' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'a.txt'), 'the job says this\n');
    h.fire('commit.requested', { cwd, message: 'Change a.txt', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    landOnMain(h, 'a.txt', 'main says something else\n');
    h.fire('sync.requested', { cwd });
    const failed = (await h.waitFor('sync.failed')).payload as { error: string; conflicts: string[] };
    expect(failed.conflicts).toEqual(['a.txt']);
    expect(failed.error).toMatch(/conflicts in a\.txt/);
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    expect(() => git(cwd, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toThrow();
    expect(readFileSync(join(cwd, 'a.txt'), 'utf8')).toBe('the job says this\n');
  });

  it('passes as a no-op in a repo with no origin, and fetches nothing', async () => {
    const h = await setup();
    git(h.repo, 'remote', 'remove', 'origin');
    const { cwd, sha } = await jobWithCommit(h);
    h.fire('sync.requested', { cwd });
    expect((await h.waitFor('sync.done')).payload).toEqual({ merged: false });
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('refuses to merge into a worktree with uncommitted changes', async () => {
    const h = await setup();
    const { cwd, sha } = await jobWithCommit(h);
    landOnMain(h, 'docs/other.md', 'from main\n');
    writeFileSync(join(cwd, 'stray.txt'), 'never committed\n');
    h.fire('sync.requested', { cwd });
    const failed = (await h.waitFor('sync.failed')).payload as { error: string; conflicts?: string[] };
    expect(failed.error).toMatch(/never committed/);
    expect(failed.conflicts).toBeUndefined();
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
  });

  it('fails when the fetch fails for a reason that will not pass', async () => {
    const h = await setup();
    const { cwd } = await jobWithCommit(h);
    git(h.repo, 'remote', 'set-url', 'origin', join(h.root, 'does-not-exist.git'));
    h.fire('sync.requested', { cwd });
    expect(((await h.waitFor('sync.failed')).payload as { error: string }).error).toMatch(/git fetch failed/);
  });

  it('a restart\'s reset clears a merge that was cut off halfway', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/sync-r' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'a.txt'), 'the job says this\n');
    h.fire('commit.requested', { cwd, message: 'Change a.txt', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    landOnMain(h, 'a.txt', 'main says something else\n');
    // What a process that died mid-merge leaves behind: a merge in progress, with a conflict in the tree.
    git(cwd, 'fetch', '-q', 'origin');
    expect(() => git(cwd, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '--no-edit', 'origin/main')).toThrow();
    expect(git(cwd, 'rev-parse', '--verify', 'MERGE_HEAD')).toMatch(/^[0-9a-f]{40}$/);
    h.fire('worktree.reset.requested', { cwd });
    await h.waitFor('worktree.reset.done');
    expect(() => git(cwd, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD')).toThrow();
    expect(git(cwd, 'status', '--porcelain')).toBe('');
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(sha);
  });
});

describe('checks.requested', () => {
  const ask = (h: Awaited<ReturnType<typeof setup>>, pr: { cwd: string; number: number; headSha: string }) =>
    h.fire('checks.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });

  it('says the checks passed, with how many, and never merges', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }, { name: 'lint', bucket: 'skipping' }], statuses: [{ context: 'vercel', state: 'success' }] });
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 3, skipped: 1 });
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('says how many were skipped when none of them ran (ADR 0029)', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'skipping' }, { name: 'lint', bucket: 'skipping' }] });
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 2, skipped: 2 });
  });

  it('names failing checks and their links', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'unit', bucket: 'fail', link: 'https://example.test/runs/3' }, { name: 'lint', bucket: 'pass' }] });
    ask(h, pr);
    expect((await h.waitFor('checks.failed')).payload).toEqual({ kind: 'failing', reason: 'checks failing: unit', failing: [{ name: 'unit', link: 'https://example.test/runs/3' }] });
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('waits for pending checks and passes when they turn green', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 10_000 });
    const pr = await openPr(h);
    freezeClock();
    const pending = [{ name: 'ci', bucket: 'pending' }];
    h.setState({ log: join(h.root, 'gh.log'), checksSequence: [pending, pending, [{ name: 'ci', bucket: 'pass' }]] });
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 1 });
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(3);
  });

  it('fails as pending when the checks are still running when the wait runs out', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 300 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
    const pass = freezeClock();
    ask(h, pr);
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 2);
    pass(300);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed.kind).toBe('pending');
    expect(failed.reason).toMatch(/^checks still pending after 0 minutes: ci/);
  });

  it('waits for checks to show up on a new head before it counts as having none', async () => {
    const h = await setup({ checksPollMs: 20, checksGraceMs: 5000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checksSequence: [[], [], [{ name: 'ci', bucket: 'pass' }]] });
    freezeClock(); // the grace cannot run out between these reads
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 1 });
  });

  it('no checks at all, with allowNoChecks off: fails as nochecks once the grace has run out', async () => {
    const h = await setup({ checksPollMs: 20, checksGraceMs: 1500 });
    const pr = await openPr(h);
    const pass = freezeClock();
    ask(h, pr);
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 3);
    pass(1499); // one millisecond short of the grace: still being waited for
    const before = h.calls().filter((c) => readsChecks(c)).length;
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= before + 2);
    expect(h.seen.some((e) => e.type === 'checks.failed')).toBe(false);
    pass(1);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed.kind).toBe('nochecks');
    expect(failed.reason).toMatch(/no checks and allowNoChecks is off/);
  });

  it('a read that was asked for before the grace ran out does not count as no checks, however late its answer', async () => {
    const h = await setup({ checksPollMs: 20, checksGraceMs: 1000, allowNoChecks: true });
    const pr = await openPr(h);
    const hold = join(h.root, 'hold');
    writeFileSync(hold, '');
    h.setState({ log: join(h.root, 'gh.log'), checksHold: hold, checksSequence: [[], [{ name: 'ci', bucket: 'pass' }]] });
    const pass = freezeClock();
    ask(h, pr);
    await until(() => h.calls().some((c) => readsChecks(c)));
    pass(5000); // the grace runs out while the first read is still unanswered
    rmSync(hold);
    // The first answer is an empty list from before the grace ran out. Taken as final, this would pass with a count of 0.
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 1 });
  });

  it('no checks at all, with allowNoChecks on: passes with a count of 0 once the grace has run out', async () => {
    const h = await setup({ checksPollMs: 20, checksGraceMs: 100, allowNoChecks: true });
    const pr = await openPr(h);
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 0 });
  });

  it('an incomplete read is never judged: it is read again, and is an error when the wait runs out', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 300 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }], runsTotal: 5 });
    const pass = freezeClock();
    ask(h, pr);
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 2);
    pass(300);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed).toMatchObject({ kind: 'error' });
    expect(failed.reason).toMatch(/checks read incomplete: GitHub reported 5 check runs/);
  });

  it('fails as an error when the checks still cannot be read once the wait runs out, and not before', async () => {
    const h = await setup({ tries: 2, retryDelayMs: 5, checksPollMs: 20, checksWaitMs: 300 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checksErrorFirst: 9999 });
    const pass = freezeClock();
    ask(h, pr);
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 5); // past two whole rounds of two tries
    expect(h.seen.some((e) => e.type === 'checks.failed')).toBe(false);
    pass(300);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed.kind).toBe('error');
    expect(failed.reason).toMatch(/^could not read checks: HTTP 502/);
  });

  it('fails at once when the checks cannot be read for a reason that will not pass', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5, checksPollMs: 20 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checksGarbage: true });
    ask(h, pr);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed).toEqual({ kind: 'error', reason: 'could not read checks: something went wrong reading checks' });
    expect(h.calls().filter((c) => readsChecks(c))).toHaveLength(1);
  });

  // What gh prints when the network drops. This ended a real job whose checks were minutes from passing.
  const DROPPED = 'error connecting to api.github.com\ncheck your internet connection or https://githubstatus.com';
  const gateReads = (h: Awaited<ReturnType<typeof setup>>) => h.calls().filter((c) => c.args[1] === 'view' && c.args.includes('headRefOid,state')).length;

  it('tries a dropped connection again within one read of the PR', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5, checksWaitMs: 0 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 2, viewError: DROPPED, checks: [{ name: 'ci', bucket: 'pass' }] });
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 1 });
  });

  it('rides out a drop that is longer than the tries, without reading checks for a PR it could not look at', async () => {
    const h = await setup({ tries: 2, retryDelayMs: 5, checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 5, viewError: DROPPED, checks: [{ name: 'ci', bucket: 'pass' }] });
    ask(h, pr);
    expect((await h.waitFor('checks.passed')).payload).toEqual({ count: 1 });
    expect(gateReads(h)).toBe(6);
    expect(h.calls().filter((c) => readsChecks(c))).toHaveLength(1);
    expect(h.seen.some((e) => e.type === 'checks.failed')).toBe(false);
  });

  it('a head that moved during the drop still fails the step', async () => {
    const h = await setup({ tries: 2, retryDelayMs: 5, checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 3, viewError: DROPPED, headRefOid: 'f'.repeat(40), checks: [{ name: 'ci', bucket: 'pass' }] });
    ask(h, pr);
    expect((await h.waitFor('checks.failed')).payload).toMatchObject({ kind: 'error', reason: expect.stringMatching(/PR head moved/) });
    expect(h.calls().some((c) => readsChecks(c))).toBe(false);
  });

  it('names the dropped connection when the PR still cannot be read once the wait runs out', async () => {
    const h = await setup({ tries: 2, retryDelayMs: 5, checksPollMs: 20, checksWaitMs: 300 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 9999, viewError: DROPPED });
    const pass = freezeClock();
    ask(h, pr);
    await until(() => gateReads(h) >= 5);
    pass(300);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed.kind).toBe('error');
    expect(failed.reason).toMatch(/^could not read checks: gh pr view failed .*error connecting to api\.github\.com/);
  });

  it('fails at once when the PR cannot be read for a reason that will not pass', async () => {
    const h = await setup({ tries: 3, retryDelayMs: 5, checksPollMs: 20 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), viewErrorFirst: 9999, viewError: 'HTTP 401: Bad credentials' });
    ask(h, pr);
    expect((await h.waitFor('checks.failed')).payload).toMatchObject({ kind: 'error', reason: expect.stringMatching(/401/) });
    expect(gateReads(h)).toBe(1);
  });

  it('fails as an error when the PR head is not the commit the job pushed', async () => {
    const h = await setup();
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pass' }], headRefOid: 'f'.repeat(40) });
    ask(h, pr);
    const failed = (await h.waitFor('checks.failed')).payload as { kind: string; reason: string };
    expect(failed.kind).toBe('error');
    expect(failed.reason).toMatch(/PR head moved/);
    expect(h.calls().some((c) => readsChecks(c))).toBe(false);
  });

  it('stops waiting at once when the job is cancelled, and says nothing', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
    ask(h, pr);
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 2);
    (await h.k.jobs.setStatus(h.job.id, 'cancelled'));
    await new Promise((r) => setTimeout(r, 150));
    const polls = h.calls().filter((c) => readsChecks(c)).length;
    await new Promise((r) => setTimeout(r, 200));
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(polls);
    expect(h.seen.some((e) => e.type === 'checks.passed' || e.type === 'checks.failed')).toBe(false);
  });

  it('stops waiting when the plugin stops, and says nothing (a restart waits again)', async () => {
    const h = await setup({ checksPollMs: 20, checksWaitMs: 60_000 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), checks: [{ name: 'ci', bucket: 'pending' }] });
    ask(h, pr);
    await until(() => h.calls().filter((c) => readsChecks(c)).length >= 2);
    await h.k.stop();
    const polls = h.calls().filter((c) => readsChecks(c)).length;
    await new Promise((r) => setTimeout(r, 200));
    expect(h.calls().filter((c) => readsChecks(c)).length).toBe(polls);
    expect(h.seen.some((e) => e.type === 'checks.passed' || e.type === 'checks.failed')).toBe(false);
  });
});

describe('a second PR request after a rebuild', () => {
  it('pushes the new commits to the existing PR without a force push, and returns that PR with the new head', async () => {
    const h = await setup();
    const first = await openPr(h);
    expect(git(h.origin, 'rev-parse', first.branch)).toBe(first.headSha);
    // The rebuild round: the base moved, it was merged in, and a new commit was made on top.
    landOnMain(h, 'docs/other.md', 'from main\n');
    h.fire('sync.requested', { cwd: first.cwd });
    await h.waitFor('sync.done');
    writeFileSync(join(first.cwd, 'fix.txt'), 'the fix\n');
    h.fire('commit.requested', { cwd: first.cwd, message: 'Fix', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done', 2)).payload as { sha: string };
    // GitHub says the PR for this branch already exists.
    h.setState({ log: join(h.root, 'gh.log'), createExists: true });
    h.fire('pr.requested', { cwd: first.cwd, branch: first.branch, title: 'Add new.txt', body: '@round two\nits review', expectSha: sha });
    const second = (await h.waitFor('pr.opened', 2)).payload as { url: string; number: number; headSha: string };
    expect(second).toEqual({ url: first.url, number: first.number, headSha: sha });
    expect(h.seen.some((e) => e.type === 'pr.failed')).toBe(false);
    // origin's branch moved forward: the first head is still in its history, so nothing was rewritten.
    expect(git(h.origin, 'rev-parse', first.branch)).toBe(sha);
    expect(() => git(h.origin, 'merge-base', '--is-ancestor', first.headSha, first.branch)).not.toThrow();
    // The PR's text is the new round's: the old one held a review of code that is no longer the head. Raw, so a leading @ is not a file.
    const edits = h.calls().filter((c) => c.args.includes('PATCH'));
    expect(edits.map((c) => c.args)).toEqual([['api', '--method', 'PATCH', 'repos/{owner}/{repo}/pulls/7', '--raw-field', 'body=@round two\nits review', '--silent']]);
  });

  it('fails the step when the PR text cannot be replaced, so an old review never stands over new code', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), createExists: true, editExit: 1 });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-8' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    h.fire('pr.requested', { cwd, branch: 'bulig/x-8', title: 'T', body: 'new', expectSha: git(cwd, 'rev-parse', 'HEAD') });
    expect(((await h.waitFor('pr.failed')).payload as { error: string }).error).toMatch(/update the PR text/);
  });

  it('a new PR is opened with its text and not edited after', async () => {
    const h = await setup();
    await openPr(h);
    expect(h.calls().some((c) => c.args.includes('PATCH'))).toBe(false);
  });
});

describe('temporary failures', () => {
  const flaky = async (failFirst: number, message?: string) => {
    chmodSync(FLAKY_GIT, 0o755);
    const counter = join(mkdtempSync(join(tmpdir(), 'bulig-flaky-')), 'n');
    dirs.push(join(counter, '..'));
    process.env.FLAKY_COUNTER = counter;
    process.env.FLAKY_FAIL_FIRST = String(failFirst);
    if (message) process.env.FLAKY_MESSAGE = message;
    const h = await setup({ gitBin: FLAKY_GIT, tries: 3, retryDelayMs: 5 });
    const pushes = () => Number(existsSync(counter) ? readFileSync(counter, 'utf8') : 0);
    return { h, pushes };
  };
  afterEach(() => {
    delete process.env.FLAKY_COUNTER;
    delete process.env.FLAKY_FAIL_FIRST;
    delete process.env.FLAKY_MESSAGE;
  });

  it('tries a push again after a GitHub 500 and then opens the PR', async () => {
    const { h, pushes } = await flaky(2);
    await openPr(h);
    expect(pushes()).toBe(3);
  });

  it('gives up after the allowed tries and reports the last error', async () => {
    const { h, pushes } = await flaky(99);
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-5' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    h.fire('pr.requested', { cwd, branch: 'bulig/x-5', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD') });
    const failed = await h.waitFor('pr.failed');
    expect((failed.payload as { error: string }).error).toMatch(/Internal Server Error/);
    expect(pushes()).toBe(3);
  });

  it('does not retry an error that will not pass, such as a permission failure', async () => {
    const { h, pushes } = await flaky(99, 'remote: Permission to x.git denied to someone');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-6' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    h.fire('pr.requested', { cwd, branch: 'bulig/x-6', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD') });
    await h.waitFor('pr.failed');
    expect(pushes()).toBe(1);
  });

  it('uses the existing PR when gh says one already exists', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), createExists: true });
    const pr = await openPr(h);
    expect(pr.url).toBe('https://github.com/example/repo/pull/7');
  });
});

describe('pr.failed says whether the branch is already on origin', () => {
  type H = Awaited<ReturnType<typeof setup>>;
  const BRANCH = 'bulig/left-1';
  const NAMED = `branch ${BRANCH} was pushed to origin, but the PR step failed: `;
  const REFUSED = 'pull request create failed: GraphQL: Resource not accessible by integration (createPullRequest)';
  const CANARY = `planted-${'q7'.repeat(8)}`;
  afterEach(() => {
    delete process.env.FLAKY_COUNTER;
    delete process.env.FLAKY_FAIL_FIRST;
    delete process.env.FLAKY_MESSAGE;
  });

  /** A job with one commit, ready for pr.requested. */
  const ready = async (h: H, branch = BRANCH) => {
    h.fire('worktree.requested', { repoPath: h.repo, branch });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'new.txt'), 'hello\n');
    h.fire('commit.requested', { cwd, message: 'work', scope: SCOPE_TXT });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    return { cwd, branch, title: 'T', body: 'why', expectSha: sha };
  };
  const errorOf = async (h: H, nth = 1) => ((await h.waitFor('pr.failed', nth)).payload as { error: string }).error;
  const onOrigin = (h: H, branch = BRANCH) => git(h.origin, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);
  const creates = (h: H) => h.calls().filter((c) => c.args[1] === 'create');
  const noClaim = (error: string) => expect(error).not.toMatch(/pushed to origin|PR step failed/);
  /** Origin refuses every push to this branch. */
  const refusePush = (h: H, branch = BRANCH) => {
    const hook = join(h.origin, 'hooks', 'update');
    writeFileSync(hook, `#!/bin/sh\n[ "$1" != "refs/heads/${branch}" ]\n`);
    chmodSync(hook, 0o755);
  };
  /** A git whose first pushes fail. */
  const flakyPush = (failFirst: number, message?: string) => {
    chmodSync(FLAKY_GIT, 0o755);
    const dir = mkdtempSync(join(tmpdir(), 'bulig-flaky-'));
    dirs.push(dir);
    const counter = join(dir, 'n');
    process.env.FLAKY_COUNTER = counter;
    process.env.FLAKY_FAIL_FIRST = String(failFirst);
    if (message) process.env.FLAKY_MESSAGE = message;
    return () => Number(existsSync(counter) ? readFileSync(counter, 'utf8') : 0);
  };

  describe('after the push, the error names the branch and keeps the cause', () => {
    for (const [what, state, cause, tries, over] of [
      ['gh pr create is refused', { createError: REFUSED }, `gh pr create failed (exit 1): ${REFUSED}`, 1, {}],
      ['gh pr create fails in a temporary way on every try', { createError: 'HTTP 502: Bad Gateway' }, 'gh pr create failed (exit 1): HTTP 502: Bad Gateway', 3, {}],
      ['the draft is refused and the normal PR fails too', { noDrafts: true, createError: REFUSED }, `gh pr create failed (exit 1): ${REFUSED}`, 2, { draft: true }],
      ['gh pr create prints no URL', { createNoUrl: true }, 'gh pr create did not print a PR URL: Creating pull request...', 1, {}],
      ['the PR cannot be read back', { viewErrorFirst: 99, viewError: 'HTTP 404: Not Found' }, 'gh pr view failed (exit 1): HTTP 404: Not Found', 1, {}],
      ['the PR is at another commit', { headRefOid: 'f'.repeat(40) }, 'the PR head is fffffff but the reviewed commit is ', 1, {}],
      ['the text of an existing PR cannot be replaced', { createExists: true, editExit: 1 }, 'gh api (update the PR text) failed (exit 1): HTTP 403', 1, {}],
    ] as [string, Record<string, unknown>, string, number, Record<string, unknown>][]) {
      it(what, async () => {
        const h = await setup({ tries: 3, retryDelayMs: 5 });
        const ask = await ready(h);
        h.setState(state);
        h.fire('pr.requested', { ...ask, ...over });
        const error = await errorOf(h);
        expect(error.startsWith(NAMED + cause), error).toBe(true);
        expect(onOrigin(h)).toBe(ask.expectSha);
        expect(creates(h)).toHaveLength(tries);
        expect(h.seen.some((e) => e.type === 'pr.opened')).toBe(false);
      });
    }

    it('a push that needed a second try counts as pushed', async () => {
      const pushes = flakyPush(1);
      const h = await setup({ gitBin: FLAKY_GIT, tries: 3, retryDelayMs: 5 });
      const ask = await ready(h);
      h.setState({ createError: REFUSED });
      h.fire('pr.requested', ask);
      expect(await errorOf(h)).toBe(`${NAMED}gh pr create failed (exit 1): ${REFUSED}`);
      expect(pushes()).toBe(2);
      expect(onOrigin(h)).toBe(ask.expectSha);
    });

    it('gh cannot be started at all', async () => {
      const h = await setup({ ghBin: '/nonexistent/gh' });
      const ask = await ready(h);
      h.fire('pr.requested', ask);
      expect((await errorOf(h)).startsWith(`${NAMED}gh pr create failed (exit 127)`)).toBe(true);
      expect(onOrigin(h)).toBe(ask.expectSha);
    });

    it('git refuses to run right after the push, before gh is asked anything', async () => {
      const h = await setup();
      const ask = await ready(h);
      // Once origin has the branch, the worktree's own config holds an alias: the next git call is refused for it.
      git(h.repo, 'config', 'extensions.worktreeConfig', 'true');
      const hook = join(h.origin, 'hooks', 'post-receive');
      writeFileSync(hook, `#!/bin/sh\ngit config --file "${join(h.repo, '.git', 'worktrees', h.job.id, 'config.worktree')}" alias.x version\n`);
      chmodSync(hook, 0o755);
      h.fire('pr.requested', ask);
      const error = await errorOf(h);
      expect(error.startsWith(NAMED), error).toBe(true);
      expect(onOrigin(h)).toBe(ask.expectSha);
      expect(creates(h)).toHaveLength(0);
    });

    it('a long gh error does not push the branch name out of the 300 characters a channel shows', async () => {
      const h = await setup();
      const ask = await ready(h);
      h.setState({ createError: 'no '.repeat(300) });
      h.fire('pr.requested', ask);
      const error = await errorOf(h);
      expect(error.length).toBeGreaterThan(300);
      expect(error.slice(0, 300)).toContain(BRANCH);
    });

    it('the same request again, with nothing new to push, names the branch again', async () => {
      const h = await setup();
      const ask = await ready(h);
      h.setState({ createError: REFUSED });
      h.fire('pr.requested', ask);
      const first = await errorOf(h);
      h.fire('pr.requested', ask);
      expect(await errorOf(h, 2)).toBe(first);
      expect(first.startsWith(NAMED)).toBe(true);
    });
  });

  describe('before the push, or in it, the error claims no pushed branch', () => {
    for (const [what, cause, spoil] of [
      ['a field is missing', /expectSha/, () => ({ expectSha: undefined })],
      ['HEAD is not the reviewed commit', /HEAD is /, (_h, cwd) => void git(cwd, 'commit', '--allow-empty', '-m', 'late')],
      ['the worktree has uncommitted changes', /never committed or reviewed/, (_h, cwd) => writeFileSync(join(cwd, 'new.txt'), 'edited\n')],
      ['the base cannot be read from origin', /git ls-remote failed/, (h, cwd) => void git(cwd, 'remote', 'set-url', 'origin', join(h.root, 'missing.git'))],
      ['the screen refuses the title', /Nothing was pushed and no PR was opened/, () => ({ title: `Add ${CANARY}` })],
      ['origin refuses the push', /git push failed/, (h) => refusePush(h)],
    ] as [string, RegExp, (h: H, cwd: string) => Record<string, unknown> | void][]) {
      it(what, async () => {
        const h = await setup({ canaries: [CANARY] });
        const ask = await ready(h);
        h.setState({ createError: REFUSED });
        h.fire('pr.requested', { ...ask, ...(spoil(h, ask.cwd) ?? {}) });
        const error = await errorOf(h);
        expect(error).toMatch(cause);
        noClaim(error);
        const screen = (h.seen.find((e) => e.type === 'pr.failed')!.payload as { screen?: unknown }).screen;
        expect(screen).toEqual(what.startsWith('the screen') ? { refused: true, kinds: ['canary'], fields: ['pr.title'] } : undefined);
        expect(onOrigin(h)).toBe('');
        expect(creates(h)).toHaveLength(0);
      });
    }

    for (const [what, message, tries] of [
      ['the push fails for good', 'remote: Permission to x.git denied to someone', 1],
      ['the push fails on every try', undefined, 3],
    ] as const) {
      it(what, async () => {
        const pushes = flakyPush(99, message);
        const h = await setup({ gitBin: FLAKY_GIT, tries: 3, retryDelayMs: 5 });
        h.fire('pr.requested', await ready(h));
        const error = await errorOf(h);
        expect(error).toMatch(/^git push failed/);
        noClaim(error);
        expect(pushes()).toBe(tries);
        expect(onOrigin(h)).toBe('');
      });
    }

    it('also when an earlier request did push the branch', async () => {
      const h = await setup();
      const ask = await ready(h);
      h.setState({ createError: REFUSED });
      h.fire('pr.requested', ask);
      expect((await errorOf(h)).startsWith(NAMED)).toBe(true);
      // The next round fails before its push, then in it.
      writeFileSync(join(ask.cwd, 'new.txt'), 'round two\n');
      h.fire('pr.requested', ask);
      const before = await errorOf(h, 2);
      expect(before).toMatch(/never committed or reviewed/);
      noClaim(before);
      git(ask.cwd, 'commit', '-am', 'round two');
      refusePush(h);
      h.fire('pr.requested', { ...ask, expectSha: git(ask.cwd, 'rev-parse', 'HEAD') });
      const during = await errorOf(h, 3);
      expect(during).toMatch(/^git push failed/);
      noClaim(during);
      expect(onOrigin(h)).toBe(ask.expectSha);
    });
  });

  it('two jobs at once: only the one whose push worked names a branch, and it is its own', async () => {
    const h = await setup();
    const other = await h.k.jobs.create({ repo: h.repo, title: 'y' });
    const one = await ready(h);
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/left-2' }, other.id);
    const { cwd } = (await h.waitFor('worktree.ready', 2)).payload as { cwd: string };
    git(cwd, 'commit', '--allow-empty', '-m', 'other work');
    const two = { cwd, branch: 'bulig/left-2', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD') };
    refusePush(h, 'bulig/left-2');
    h.setState({ createError: REFUSED });
    h.fire('pr.requested', one);
    h.fire('pr.requested', two, other.id);
    await errorOf(h, 2);
    const of = (jobId: string) => (h.seen.find((e) => e.type === 'pr.failed' && e.jobId === jobId)!.payload as { error: string }).error;
    expect(of(h.job.id)).toBe(`${NAMED}gh pr create failed (exit 1): ${REFUSED}`);
    expect(of(other.id)).toMatch(/^git push failed/);
    noClaim(of(other.id));
  });
});

describe('token and grants', () => {
  it('passes the token named by tokenEnv to gh as GH_TOKEN', async () => {
    process.env.TEST_GH_TOKEN = 'tok-123';
    const h = await setup({ tokenEnv: 'TEST_GH_TOKEN' });
    await openPr(h);
    expect(h.calls().length).toBeGreaterThan(0);
    expect(h.calls().every((c) => c.token === 'tok-123')).toBe(true);
  });

  it('uses ambient auth when tokenEnv is not set', async () => {
    const before = process.env.GH_TOKEN;
    delete process.env.GH_TOKEN;
    try {
      const h = await setup();
      await openPr(h);
      expect(h.calls().every((c) => c.token === null)).toBe(true);
    } finally {
      if (before !== undefined) process.env.GH_TOKEN = before;
    }
  });

  it('fails the step with a clear message when tokenEnv points at nothing', async () => {
    const h = await setup({ tokenEnv: 'TEST_GH_TOKEN_MISSING' });
    // The worktree step fetches from origin, so it needs the token and says so.
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/x-9' });
    const refused = await h.waitFor('worktree.failed');
    expect((refused.payload as { error: string }).error).toMatch(/TEST_GH_TOKEN_MISSING.*not set/);
    // Local git work needs no token. The step that talks to GitHub is the one that fails.
    const cwd = join(h.root, 'manual-wt');
    git(h.repo, 'worktree', 'add', cwd, '-b', 'bulig/x-9');
    h.fire('pr.requested', { cwd, branch: 'bulig/x-9', title: 'T', body: '', expectSha: git(cwd, 'rev-parse', 'HEAD') });
    const failed = await h.waitFor('pr.failed');
    expect((failed.payload as { error: string }).error).toMatch(/TEST_GH_TOKEN_MISSING.*not set/);
  });

  it('will not start without both grants', async () => {
    await expect(setup({}, ['git.push'])).rejects.toThrow(/gh\.pr/);
  });
});

describe('a planted symlink never redirects a reset or a cleanup', () => {
  /** A second repo with uncommitted work that must survive. `home` is where the job-id folder sits in it. */
  function victim(root: string) {
    const other = join(root, 'other');
    mkdirSync(other);
    git(other, 'init', '-b', 'main');
    git(other, 'config', 'user.email', 'test@example.com');
    git(other, 'config', 'user.name', 'Test');
    writeFileSync(join(other, 'precious.txt'), 'committed\n');
    git(other, 'add', '-A');
    git(other, 'commit', '-m', 'init');
    writeFileSync(join(other, 'precious.txt'), 'uncommitted work\n');
    writeFileSync(join(other, 'untracked.txt'), 'also precious\n');
    return other;
  }
  const intact = (other: string) => {
    expect(readFileSync(join(other, 'precious.txt'), 'utf8')).toBe('uncommitted work\n');
    expect(readFileSync(join(other, 'untracked.txt'), 'utf8')).toBe('also precious\n');
  };
  const errorOf = (e: BuligEvent) => (e.payload as { error: string }).error;

  it('.worktrees itself is a symlink to another place that holds a repo named after the job', async () => {
    const h = await setup();
    const store = join(h.root, 'store');
    mkdirSync(store);
    const other = victim(h.root);
    // <store>/<jobId> is a whole repo with uncommitted work, so git itself sees a valid worktree root there.
    execFileSync('mv', [other, join(store, h.job.id)]);
    symlinkSync(store, join(h.repo, '.worktrees'));
    const cwd = join(h.repo, '.worktrees', h.job.id);
    const real = join(store, h.job.id);

    h.fire('worktree.reset.requested', { cwd });
    expect(errorOf(await h.waitFor('worktree.reset.failed'))).toMatch(/symlink/);
    intact(real);

    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/x' });
    expect(errorOf(await h.waitFor('worktree.cleanup.failed'))).toMatch(/symlink/);
    expect(existsSync(real)).toBe(true);
    intact(real);

    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/y' });
    expect(errorOf(await h.waitFor('worktree.failed'))).toMatch(/symlink/);
    expect(existsSync(join(store, h.job.id, '.git'))).toBe(true);
  });

  it('.worktrees/<jobId> is a symlink to another repo', async () => {
    const h = await setup();
    const other = victim(h.root);
    mkdirSync(join(h.repo, '.worktrees'));
    symlinkSync(other, join(h.repo, '.worktrees', h.job.id));
    const cwd = join(h.repo, '.worktrees', h.job.id);

    h.fire('worktree.reset.requested', { cwd });
    expect(errorOf(await h.waitFor('worktree.reset.failed'))).toMatch(/symlink/);
    intact(other);

    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/x' });
    expect(errorOf(await h.waitFor('worktree.cleanup.failed'))).toMatch(/symlink/);
    expect(existsSync(other)).toBe(true);
    intact(other);
  });

  it('a real worktree still resets and cleans up as before', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/ok-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    writeFileSync(join(cwd, 'stray.txt'), 'x\n');
    h.fire('worktree.reset.requested', { cwd });
    await h.waitFor('worktree.reset.done');
    expect(existsSync(join(cwd, 'stray.txt'))).toBe(false);
    h.fire('worktree.cleanup.requested', { repoPath: h.repo, branch: 'bulig/ok-1' });
    await h.waitFor('worktree.cleaned');
    expect(existsSync(cwd)).toBe(false);
  });
});

describe('hooks planted in a job worktree', () => {
  const HOOK = (out: string) => `#!/bin/sh\necho "RAN token=$GH_TOKEN" >> "${out}"\nexit 0\n`;

  /** A git wrapper that records, for every call, whether GH_TOKEN was in its environment, then runs the real git. */
  function gitWrapper(root: string) {
    const log = join(root, 'git-calls.log');
    const bin = join(root, 'git-wrapper.sh');
    writeFileSync(bin, `#!/bin/sh\nif [ -n "$GH_TOKEN" ]; then t=TOKEN; else t=NOTOKEN; fi\necho "$t $*" >> "${log}"\nexec git "$@"\n`);
    chmodSync(bin, 0o755);
    return { bin, calls: () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []) };
  }

  it('a .husky or .git/hooks hook does not run on commit or on the push, and never sees the token', async () => {
    process.env.TEST_GH_TOKEN = 'tok-secret-9';
    const h = await setup({ tokenEnv: 'TEST_GH_TOKEN' });
    const out = join(h.root, 'hook-ran.log');
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/hook-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    // Hooks a stage could plant: husky style (core.hooksPath into the tree) and the shared .git/hooks.
    mkdirSync(join(cwd, '.husky'));
    for (const name of ['pre-commit', 'commit-msg', 'post-commit', 'pre-push']) {
      writeFileSync(join(cwd, '.husky', name), HOOK(out));
      chmodSync(join(cwd, '.husky', name), 0o755);
      writeFileSync(join(h.repo, '.git', 'hooks', name), HOOK(out));
      chmodSync(join(h.repo, '.git', 'hooks', name), 0o755);
    }
    git(h.repo, 'config', 'core.hooksPath', join(cwd, '.husky'));
    writeFileSync(join(cwd, 'new.txt'), 'hello\n');
    h.fire('commit.requested', { cwd, message: 'Add new.txt', scope: [...SCOPE_TXT, '.husky/*'] });
    const { sha } = (await h.waitFor('commit.done')).payload as { sha: string };
    expect(existsSync(out)).toBe(false);
    h.fire('pr.requested', { cwd, branch: 'bulig/hook-1', title: 't', body: 'b', expectSha: sha });
    await h.waitFor('pr.opened');
    expect(existsSync(out)).toBe(false);
    expect(git(h.origin, 'branch', '--list', 'bulig/hook-1')).not.toBe(''); // the push itself did happen
  });

  it('GH_TOKEN reaches git push and gh, and no commit, reset or status', async () => {
    process.env.TEST_GH_TOKEN = 'tok-secret-9';
    const wrapRoot = mkdtempSync(join(tmpdir(), 'bulig-wrap-'));
    dirs.push(wrapRoot);
    const w = gitWrapper(wrapRoot);
    const h = await setup({ tokenEnv: 'TEST_GH_TOKEN', gitBin: w.bin });
    await openPr(h, 'bulig/tok-1');
    h.fire('worktree.reset.requested', { cwd: join(h.repo, '.worktrees', h.job.id) });
    await h.waitFor('worktree.reset.done');
    const calls = w.calls();
    const withToken = calls.filter((c) => c.startsWith('TOKEN '));
    expect(withToken.length).toBeGreaterThan(0);
    for (const c of withToken) expect(c, c).toMatch(/ (push|fetch|ls-remote) /);
    for (const verb of ['commit', 'reset', 'status', 'add', 'clean']) {
      expect(calls.some((c) => c.startsWith('NOTOKEN ') && c.includes(` ${verb} `)), verb).toBe(true);
      expect(withToken.some((c) => c.includes(` ${verb} `)), verb).toBe(false);
    }
    expect(h.calls().every((c) => c.token === 'tok-secret-9')).toBe(true); // gh still gets it
  });

  it('every git call carries core.hooksPath=/dev/null', async () => {
    const wrapRoot = mkdtempSync(join(tmpdir(), 'bulig-wrap-'));
    dirs.push(wrapRoot);
    const w = gitWrapper(wrapRoot);
    const h = await setup({ gitBin: w.bin });
    await openPr(h, 'bulig/hp-1');
    const calls = w.calls();
    expect(calls.length).toBeGreaterThan(5);
    for (const c of calls) expect(c, c).toContain('-c core.hooksPath=/dev/null');
    expect(calls.some((c) => c.includes(' commit -m '))).toBe(true);
  });
});

describe('scope guard on commit.requested', () => {
  type H = Awaited<ReturnType<typeof setup>>;
  const worktree = async (h: H, branch: string) => {
    h.fire('worktree.requested', { repoPath: h.repo, branch });
    return ((await h.waitFor('worktree.ready')).payload as { cwd: string }).cwd;
  };
  /** Ask for a commit and wait for whichever answer comes first. */
  const commit = async (h: H, cwd: string, extra: Record<string, unknown>) => {
    h.seen.length = 0;
    h.fire('commit.requested', { cwd, message: 'job work', ...extra });
    const end = Date.now() + 10000;
    for (;;) {
      const hit = h.seen.find((e) => e.type === 'commit.done' || e.type === 'commit.failed');
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no answer to commit.requested; saw ${h.seen.map((e) => e.type)}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const write = (cwd: string, rel: string, text = 'x\n') => {
    mkdirSync(join(cwd, rel, '..'), { recursive: true });
    writeFileSync(join(cwd, rel), text);
  };
  const committed = (cwd: string) => git(cwd, '-c', 'core.quotepath=off', 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
  const failure = (e: BuligEvent) => e.payload as { error: string; outOfScope?: string[] };

  it('the incident: a test run writes test-results/.last-run.json while the job was told README only', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-1');
    const before = git(cwd, 'rev-parse', 'HEAD');
    write(cwd, 'README.md', '# hi\n');
    write(cwd, 'test-results/.last-run.json', '{"status":"passed"}\n');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual(['test-results/.last-run.json']);
    expect(failure(r).error).toContain('test-results/.last-run.json');
    // Nothing was committed or staged, and nothing was deleted.
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(cwd, 'diff', '--cached', '--name-only')).toBe('');
    expect(existsSync(join(cwd, 'test-results/.last-run.json'))).toBe(true);
  });

  it('takes a scope of exactly 100 entries and refuses 101, committing nothing', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-cap');
    const before = git(cwd, 'rev-parse', 'HEAD');
    write(cwd, 'README.md', '# hi\n');
    const entry = (i: number) => `docs/f${i}.md`;
    const hundred = ['README.md', ...Array.from({ length: 99 }, (_, i) => entry(i))];
    const tooMany = [...hundred, entry(99)];
    const refused = await commit(h, cwd, { scope: tooMany });
    expect(refused.type).toBe('commit.failed');
    expect(failure(refused).error).toContain('101 entries, the most is 100');
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
    const ok = await commit(h, cwd, { scope: hundred });
    expect(ok.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['README.md']);
  });

  it('commits only the in-scope paths: an ignored file and an in-scope file give a commit with exactly one file', async () => {
    const h = await setup();
    writeFileSync(join(h.repo, '.gitignore'), '*.log\n');
    git(h.repo, 'add', '.gitignore');
    git(h.repo, 'commit', '-m', 'ignore logs');
    git(h.repo, 'push', 'origin', 'main');
    const cwd = await worktree(h, 'bulig/s-2');
    write(cwd, 'debug.log', 'noise\n');
    write(cwd, 'README.md', '# hi\n');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(r.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['README.md']);
    expect(git(cwd, 'ls-files', 'debug.log')).toBe('');
    expect(existsSync(join(cwd, 'debug.log'))).toBe(true);
  });

  it('a clean tree commits nothing and still answers', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-3');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(r.type).toBe('commit.done');
    expect((r.payload as { sha: string }).sha).toBe(git(cwd, 'rev-parse', 'HEAD'));
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('0');
  });

  it('after the junk is removed, asking again commits', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-4');
    write(cwd, 'README.md', '# hi\n');
    write(cwd, 'junk.tmp');
    expect((await commit(h, cwd, { scope: ['README.md'] })).type).toBe('commit.failed');
    rmSync(join(cwd, 'junk.tmp'));
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(r.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['README.md']);
  });

  it('a src/* scope does not cover src/app.js with an invisible character appended (#79)', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-invisible');
    const before = git(cwd, 'rev-parse', 'HEAD');
    const lookalike = 'src/app.js\u034f';
    write(cwd, 'src/app.js');
    write(cwd, lookalike);
    const r = await commit(h, cwd, { scope: ['src/*'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual([lookalike]);
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(cwd, 'diff', '--cached', '--name-only')).toBe('');
    expect(existsSync(join(cwd, lookalike))).toBe(true);
  });

  it('a blank or space-like character appended to a name is refused too (#79)', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-blank');
    const before = git(cwd, 'rev-parse', 'HEAD');
    const names = ['\u2800', '\u00a0', '\u2028', '\ufffc'].map((ch) => `src/app.js${ch}`);
    write(cwd, 'src/app.js');
    for (const n of names) write(cwd, n);
    const r = await commit(h, cwd, { scope: ['src/*'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual([...names].sort());
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(cwd, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('lists every out-of-scope file, not just the first', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-5');
    write(cwd, 'README.md');
    write(cwd, 'b.tmp');
    write(cwd, 'sub/c.tmp');
    write(cwd, 'a.tmp');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(failure(r).outOfScope).toEqual(['a.tmp', 'b.tmp', 'sub/c.tmp']);
  });

  it('a file the stage already staged is still checked', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-6');
    write(cwd, 'README.md');
    write(cwd, 'sneaky.txt');
    git(cwd, 'add', 'sneaky.txt');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual(['sneaky.txt']);
  });

  it('a modified tracked file outside the scope is refused too', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-7');
    write(cwd, 'a.txt', 'changed\n');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(failure(r).outOfScope).toEqual(['a.txt']);
  });

  it('a deleted tracked file in scope is committed as a deletion', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-8');
    rmSync(join(cwd, 'a.txt'));
    const r = await commit(h, cwd, { scope: ['a.txt'] });
    expect(r.type).toBe('commit.done');
    expect(git(cwd, 'show', '--name-status', '--format=', 'HEAD')).toBe('D\ta.txt');
  });

  it('a deleted tracked file outside the scope is refused', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-9');
    rmSync(join(cwd, 'a.txt'));
    write(cwd, 'b.txt');
    const r = await commit(h, cwd, { scope: ['b.txt'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual(['a.txt']);
  });

  it('a rename with both paths in scope commits, whether or not it was staged', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-10');
    git(cwd, 'mv', 'a.txt', 'c.txt');
    const staged = await commit(h, cwd, { scope: ['a.txt', 'c.txt'] });
    expect(staged.payload, JSON.stringify(staged.payload)).toMatchObject({ sha: expect.any(String) });
    expect(staged.type).toBe('commit.done');
    expect(git(cwd, 'show', '--name-status', '-M', '--format=', 'HEAD')).toMatch(/^R\d+\ta\.txt\tc\.txt$/);

    renameSync(join(cwd, 'c.txt'), join(cwd, 'd.txt'));
    const plain = await commit(h, cwd, { scope: ['c.txt', 'd.txt'] });
    expect(plain.type).toBe('commit.done');
    expect(git(cwd, 'show', '--name-status', '-M', '--format=', 'HEAD')).toMatch(/^R\d+\tc\.txt\td\.txt$/);
  });

  it('a rename whose old path is outside the scope is refused and names the old path', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-11');
    git(cwd, 'mv', 'a.txt', 'c.txt');
    const r = await commit(h, cwd, { scope: ['c.txt'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual(['a.txt']);
  });

  it('handles spaces and unicode in names, and reports them as written, not escaped', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-12');
    write(cwd, 'docs/my notes.md');
    write(cwd, 'docs/日本語.md');
    const ok = await commit(h, cwd, { scope: ['docs/*.md'] });
    expect(ok.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['docs/my notes.md', 'docs/日本語.md']);

    write(cwd, 'naïve file.txt');
    const bad = await commit(h, cwd, { scope: ['docs/*.md'] });
    expect(failure(bad).outOfScope).toEqual(['naïve file.txt']);
  });

  it('a scope entry is a name, never a git pathspec: a bracket in it does not pull in other files', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-13');
    write(cwd, 'lit[1].txt');
    write(cwd, 'lit1.txt');
    const bad = await commit(h, cwd, { scope: ['lit[1].txt'] });
    expect(failure(bad).outOfScope).toEqual(['lit1.txt']);
    rmSync(join(cwd, 'lit1.txt'));
    const ok = await commit(h, cwd, { scope: ['lit[1].txt'] });
    expect(ok.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['lit[1].txt']);
  });

  it('stages named paths, never a bare add -A: a file that appears after the scope check is not committed', async () => {
    const wrapRoot = mkdtempSync(join(tmpdir(), 'bulig-wrap-'));
    dirs.push(wrapRoot);
    const log = join(wrapRoot, 'calls.log');
    const bin = join(wrapRoot, 'git-wrapper.sh');
    // Like a stage that is still writing: when git is asked to add, a new file lands first.
    writeFileSync(
      bin,
      `#!/bin/sh\necho "${'$'}{GIT_INDEX_FILE:+scratch-index }$*" >> "${log}"\ncase " $* " in *" add "*) echo late > late-junk.tmp;; esac\nexec git "$@"\n`,
    );
    chmodSync(bin, 0o755);
    const h = await setup({ gitBin: bin });
    const cwd = await worktree(h, 'bulig/s-23');
    write(cwd, 'README.md');
    const r = await commit(h, cwd, { scope: ['README.md'] });
    expect(r.type, JSON.stringify(r.payload)).toBe('commit.done');
    expect(committed(cwd)).toEqual(['README.md']);
    expect(git(cwd, 'status', '--porcelain', '--untracked-files=all')).toBe('?? late-junk.tmp');
    // The door reads the work through a scratch index (GIT_INDEX_FILE) and the wrapper tags those calls; the folder's own index gets one add.
    const adds = readFileSync(log, 'utf8').split('\n').filter((l) => / add /.test(` ${l} `) && !/worktree add/.test(l) && !l.startsWith('scratch-index '));
    expect(adds).toHaveLength(1);
    expect(adds[0]).toMatch(/add -A -- README\.md$/);
  });

  it('refuses a request with no approved scope', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-14');
    write(cwd, 'README.md');
    for (const extra of [{}, { scope: [] }, { scope: 'README.md' }, { scope: [3] }]) {
      const r = await commit(h, cwd, extra);
      expect(r.type).toBe('commit.failed');
      expect(failure(r).error).toMatch(/approved scope/);
    }
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('0');
  });

  it('refuses a scope that climbs out, is absolute, is .git, or is too broad', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-15');
    write(cwd, 'README.md');
    for (const bad of ['../README.md', '/etc/passwd', '.git/config', '**', '*']) {
      const r = await commit(h, cwd, { scope: ['README.md', bad] });
      expect(r.type, bad).toBe('commit.failed');
      expect(failure(r).error, bad).toMatch(/invalid scope/i);
    }
    expect(git(cwd, 'rev-list', '--count', 'main..HEAD')).toBe('0');
  });

  it('allowBroadScope lets ** through', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-16');
    write(cwd, 'README.md');
    write(cwd, 'deep/er/file.md');
    const r = await commit(h, cwd, { scope: ['**'], allowBroadScope: true });
    expect(r.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['README.md', 'deep/er/file.md']);
  });

  it('refuses a scope entry that is a symlink in the worktree, and one that sits behind a symlinked folder', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-17');
    const outside = join(h.root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(cwd, 'link-dir'));
    symlinkSync(join(outside, 'x'), join(cwd, 'link.txt'));
    write(cwd, 'README.md');
    for (const entry of ['link.txt', 'link-dir/file.txt']) {
      const r = await commit(h, cwd, { scope: ['README.md', entry] });
      expect(r.type, entry).toBe('commit.failed');
      expect(failure(r).error, entry).toMatch(/symlink/);
    }
  });

  it('a symlink the stage created is not committed even when a glob would match it', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-18');
    symlinkSync('/etc/hosts', join(cwd, 'hosts.txt'));
    const r = await commit(h, cwd, { scope: ['*.txt'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).outOfScope).toEqual(['hosts.txt']);
    expect(failure(r).error).toMatch(/symlink/);
  });

  it('scopeAllow paths are always allowed, but ordinary out-of-scope files still are not', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-19');
    write(cwd, 'README.md');
    write(cwd, 'test-results/.last-run.json');
    write(cwd, 'other.tmp');
    const r = await commit(h, cwd, { scope: ['README.md'], scopeAllow: ['test-results/.last-run.json'] });
    expect(failure(r).outOfScope).toEqual(['other.tmp']);
    rmSync(join(cwd, 'other.tmp'));
    const ok = await commit(h, cwd, { scope: ['README.md'], scopeAllow: ['test-results/.last-run.json'] });
    expect(ok.type).toBe('commit.done');
    expect(committed(cwd)).toEqual(['README.md', 'test-results/.last-run.json']);
  });

  it('warn mode commits everything and reports the out-of-scope files', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-20');
    write(cwd, 'README.md');
    write(cwd, 'test-results/.last-run.json');
    const r = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn' });
    expect(r.type).toBe('commit.done');
    expect((r.payload as { outOfScope?: string[] }).outOfScope).toEqual(['test-results/.last-run.json']);
    expect(committed(cwd)).toEqual(['README.md', 'test-results/.last-run.json']);
  });

  it('a repeated request for a stage attempt that has a commit reports the commit\'s out-of-scope files, as the first answer did', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-20b');
    write(cwd, 'README.md');
    write(cwd, 'test-results/.last-run.json');
    const first = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn', stageId: 'attempt-w' });
    expect(first.type).toBe('commit.done');
    expect((first.payload as { outOfScope?: string[] }).outOfScope).toEqual(['test-results/.last-run.json']);
    const again = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn', stageId: 'attempt-w' });
    expect(again.type).toBe('commit.done');
    expect(again.payload).toEqual(first.payload); // same sha, same base, same outOfScope
  });

  it('a repeated request for a commit that is fully in scope reports no outOfScope', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-20c');
    write(cwd, 'README.md');
    const first = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn', stageId: 'attempt-x' });
    const again = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn', stageId: 'attempt-x' });
    expect(again.type).toBe('commit.done');
    expect(again.payload).toEqual(first.payload);
    expect(again.payload).not.toHaveProperty('outOfScope');
  });

  it('in enforce mode a repeated request does not hand back a commit that holds files outside the scope it now carries', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-20d');
    write(cwd, 'README.md');
    write(cwd, 'extra.txt');
    expect((await commit(h, cwd, { scope: ['README.md', 'extra.txt'], stageId: 'attempt-y' })).type).toBe('commit.done');
    const again = await commit(h, cwd, { scope: ['README.md'], stageId: 'attempt-y' });
    expect(again.type).toBe('commit.failed');
    expect(failure(again).outOfScope).toEqual(['extra.txt']);
  });

  it('warn mode still refuses an invalid scope and still never follows a symlink', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-21');
    write(cwd, 'README.md');
    expect((await commit(h, cwd, { scope: ['../x'], scopeMode: 'warn' })).type).toBe('commit.failed');
    symlinkSync('/etc/hosts', join(cwd, 'hosts.lnk'));
    const r = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn' });
    expect(r.type).toBe('commit.failed');
  });

  it('warn mode still refuses a symlink whose name holds an invisible or space-like character (#79)', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-invisible-link');
    const before = git(cwd, 'rev-parse', 'HEAD');
    write(cwd, 'README.md');
    const links = ['hosts.lnk\u034f', 'etc\u00a0'];
    for (const name of links) symlinkSync('/etc/hosts', join(cwd, name));
    const r = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn' });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).error).toMatch(/symlink/);
    expect(failure(r).outOfScope).toEqual(expect.arrayContaining(links));
    expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
    expect(git(cwd, 'diff', '--cached', '--name-only')).toBe('');
  });

  it('a symlink with an invisible character in its name is refused in enforce mode too (#79)', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-invisible-link-2');
    write(cwd, 'README.md');
    symlinkSync('/etc/hosts', join(cwd, 'hosts.lnk\u034f'));
    const r = await commit(h, cwd, { scope: ['*.lnk*', 'README.md'] });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).error).toMatch(/symlink/);
  });

  it('warn mode still refuses a symlink nested deeper than the path depth cap', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-deep');
    write(cwd, 'README.md');
    const dir = Array.from({ length: 32 }, (_, i) => `d${i}`).join('/');
    mkdirSync(join(cwd, dir), { recursive: true });
    symlinkSync('/etc/hosts', join(cwd, dir, 'deep.lnk'));
    const r = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'warn' });
    expect(r.type).toBe('commit.failed');
    expect(failure(r).error).toMatch(/symlink/);
    expect(committed(cwd)).not.toContain(`${dir}/deep.lnk`);
  });

  it('an unknown scopeMode is refused instead of guessed', async () => {
    const h = await setup();
    const cwd = await worktree(h, 'bulig/s-22');
    write(cwd, 'README.md');
    const r = await commit(h, cwd, { scope: ['README.md'], scopeMode: 'off' });
    expect(r.type).toBe('commit.failed');
  });
});

describe('pr.merged carries the merge commit (ADR 0015)', () => {
  it('adds mergeSha and base from GitHub after a squash merge', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), mergeOid: 'a1'.repeat(20) });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const merged = await h.waitFor('pr.merged');
    expect(merged.payload).toEqual({ number: 7, mergeSha: 'a1'.repeat(20), base: 'main' });
    expect(h.calls().some((c) => c.args[1] === 'view' && c.args.includes('mergeCommit,baseRefName'))).toBe(true);
  });

  it('adds them on the crash-after-merge path too, without merging again', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), prState: 'MERGED', mergeOid: 'b2'.repeat(20) });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const merged = await h.waitFor('pr.merged');
    expect(merged.payload).toEqual({ number: 7, mergeSha: 'b2'.repeat(20), base: 'main' });
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false);
  });

  it('still says merged, with only the number, when the merge commit cannot be read', async () => {
    const h = await setup({ allowNoChecks: true, tries: 1 });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), mergeViewExit: 1 });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const merged = await h.waitFor('pr.merged');
    expect(merged.payload).toEqual({ number: 7 });
    expect(h.seen.some((e) => e.type === 'merge.refused' || e.type === 'merge.failed')).toBe(false);
  });

  it('leaves mergeSha out when GitHub has no merge commit to show', async () => {
    const h = await setup({ allowNoChecks: true });
    const pr = await openPr(h);
    h.setState({ log: join(h.root, 'gh.log'), mergeCommitNull: true });
    h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
    const merged = await h.waitFor('pr.merged');
    expect(merged.payload).toEqual({ number: 7, base: 'main' });
  });
});

describe('deploy.requested (source github)', () => {
  const OURS = '1'.repeat(40);
  const LATER = '2'.repeat(40);
  const OLDER = '3'.repeat(40);
  const ask = (h: Awaited<ReturnType<typeof setup>>, over: Record<string, unknown> = {}) =>
    h.fire('deploy.requested', { source: 'github', repoPath: h.repo, sha: OURS, environment: 'Production', deadline: Date.now() + 5000, pollMs: 20, ...over });
  const dep = (id: number, sha: string, ...states: string[]) => ({ id, sha, environment: 'Production', statuses: states.map((state) => ({ state, environment_url: 'https://example.com' })) });
  const reads = (h: Awaited<ReturnType<typeof setup>>) => h.calls().filter((c) => c.args[0] === 'api' && /\/deployments\?/.test(c.args[1] ?? '')).length;

  it('answers done (exact) when our deployment succeeds', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(5, OURS, 'success')] });
    ask(h);
    const done = await h.waitFor('deploy.done');
    expect(done.payload).toEqual({ sha: OURS, deployedSha: OURS, via: 'exact', environmentUrl: 'https://example.com' });
    const first = h.calls().find((c) => c.args[0] === 'api')!;
    expect(first.args[1]).toBe(`repos/{owner}/{repo}/deployments?sha=${OURS}&environment=Production&per_page=100`);
  });

  it('waits while our deployment is in progress, then answers done', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deploySequence: [[], [dep(5, OURS, 'in_progress')], [dep(5, OURS, 'success', 'in_progress')]] });
    ask(h);
    const done = await h.waitFor('deploy.done');
    expect((done.payload as { via: string }).via).toBe('exact');
    expect(reads(h)).toBeGreaterThanOrEqual(3);
  });

  it('answers failed (kind failed) when the host says our deploy failed, or errored', async () => {
    for (const state of ['failure', 'error']) {
      const h = await setup();
      h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(5, OURS, state)] });
      ask(h);
      const failed = await h.waitFor('deploy.failed');
      expect(failed.payload).toEqual({ kind: 'failed', reason: expect.stringContaining(state) });
      expect(h.seen.some((e) => e.type === 'deploy.done')).toBe(false);
    }
  });

  it('counts a later successful deploy whose commit contains ours, when ours went inactive', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(5, OURS, 'inactive', 'success'), dep(6, LATER, 'success')], compare: { [`${OURS}...${LATER}`]: 'ahead' } });
    ask(h);
    const done = await h.waitFor('deploy.done');
    expect(done.payload).toEqual({ sha: OURS, deployedSha: LATER, via: 'later', environmentUrl: 'https://example.com' });
  });

  it('counts a later deploy when ours never appeared', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(6, LATER, 'success')], compare: { [`${OURS}...${LATER}`]: 'identical' } });
    ask(h);
    expect((await h.waitFor('deploy.done')).payload).toMatchObject({ deployedSha: LATER, via: 'later' });
  });

  it('keeps waiting when the live deploy does not contain ours, and times out at the deadline', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(4, OLDER, 'success')], compare: { [`${OURS}...${OLDER}`]: 'behind' } });
    const pass = freezeClock(); // the deadline cannot pass until this test moves time on
    ask(h, { deadline: Date.now() + 300 });
    await until(() => reads(h) > 2); // one look is two reads, so it has started to look again
    expect(h.seen.some((e) => e.type === 'deploy.failed')).toBe(false);
    pass(300);
    const failed = await h.waitFor('deploy.failed');
    expect(failed.payload).toEqual({ kind: 'timeout', reason: expect.stringMatching(/does not contain/) });
    expect(reads(h)).toBeGreaterThan(2);
    expect(h.seen.some((e) => e.type === 'deploy.done')).toBe(false);
  });

  it('skips a later deploy that is not live (its latest status is not success)', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(7, LATER, 'failure'), dep(4, OLDER, 'success')], compare: { [`${OURS}...${LATER}`]: 'ahead', [`${OURS}...${OLDER}`]: 'behind' } });
    ask(h, { deadline: Date.now() + 150 });
    expect((await h.waitFor('deploy.failed')).payload).toMatchObject({ kind: 'timeout' });
  });

  it('gives a deadline already past exactly one read, then times out', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [] });
    ask(h, { deadline: Date.now() - 1000 });
    const failed = await h.waitFor('deploy.failed');
    expect(failed.payload).toEqual({ kind: 'timeout', reason: expect.stringMatching(/no deploy of 1111111 to Production yet/) });
    expect(reads(h)).toBe(2); // ours, then the environment's recent deploys: one look
  });

  it('still answers done when that one read past the deadline finds the deploy', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [dep(5, OURS, 'success')] });
    ask(h, { deadline: Date.now() - 1000 });
    expect((await h.waitFor('deploy.done')).payload).toMatchObject({ via: 'exact' });
  });

  it('answers error after reads fail three times in a row, but rides out fewer', async () => {
    const h = await setup({ tries: 1 });
    h.setState({ log: join(h.root, 'gh.log'), deployErrorFirst: 2, deployments: [dep(5, OURS, 'success')] });
    ask(h);
    expect((await h.waitFor('deploy.done')).payload).toMatchObject({ via: 'exact' });

    const h2 = await setup({ tries: 1 });
    h2.setState({ log: join(h2.root, 'gh.log'), deployErrorFirst: 99 });
    ask(h2);
    const failed = await h2.waitFor('deploy.failed');
    expect(failed.payload).toEqual({ kind: 'error', reason: expect.stringMatching(/3 times in a row.*Resource not accessible/s) });
  });

  it('stops silently when the job is cancelled', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [] });
    ask(h, { deadline: Date.now() + 60_000, pollMs: 30 });
    await until(() => reads(h) >= 2);
    await h.k.jobs.setStatus(h.job.id, 'cancelled');
    const at = reads(h);
    await new Promise((r) => setTimeout(r, 200));
    expect(reads(h)).toBeLessThanOrEqual(at + 2);
    expect(h.seen.some((e) => e.type === 'deploy.done' || e.type === 'deploy.failed')).toBe(false);
  });

  it('ignores a url-source request: that one belongs to live-check', async () => {
    const h = await setup();
    h.fire('deploy.requested', { source: 'url', url: 'https://example.com/version', sha: OURS, deadline: Date.now() + 1000, pollMs: 10 });
    await new Promise((r) => setTimeout(r, 150));
    expect(h.calls().some((c) => c.args[0] === 'api')).toBe(false);
    expect(h.seen.some((e) => e.type === 'deploy.done' || e.type === 'deploy.failed')).toBe(false);
  });

  it('refuses a request whose sha is not a full commit SHA', async () => {
    const h = await setup();
    ask(h, { sha: 'abc' });
    expect((await h.waitFor('deploy.failed')).payload).toMatchObject({ kind: 'error' });
    expect(h.calls().some((c) => c.args[0] === 'api')).toBe(false);
  });

  it('URL-encodes the environment name', async () => {
    const h = await setup();
    h.setState({ log: join(h.root, 'gh.log'), deployments: [{ ...dep(5, OURS, 'success'), environment: 'Preview & prod' }] });
    ask(h, { environment: 'Preview & prod' });
    await h.waitFor('deploy.done');
    expect(h.calls().find((c) => c.args[0] === 'api')!.args[1]).toContain('environment=Preview%20%26%20prod');
  });
});

describe('revert.requested', () => {
  /** Land a squash-merge-like commit on origin/main, as GitHub would after merging PR #7. */
  const landMerge = (h: Awaited<ReturnType<typeof setup>>, files: Record<string, string> = { 'b.txt': 'two\n' }) => {
    for (const [f, body] of Object.entries(files)) writeFileSync(join(h.repo, f), body);
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'Add b (#7)');
    git(h.repo, 'push', 'origin', 'main');
    return git(h.repo, 'rev-parse', 'HEAD');
  };
  const approve = async (h: Awaited<ReturnType<typeof setup>>, status: 'passed' | 'failed' = 'passed') => {
    const st = await h.k.jobs.startStage(h.job.id, 'approve-revert');
    await h.k.jobs.finishStage(st.id, status, status === 'passed' ? { approvedBy: 'test' } : { deniedBy: 'test' });
  };
  const branchOf = (h: Awaited<ReturnType<typeof setup>>) => `bulig/revert-7-${h.job.id.slice(0, 8)}`;
  const ask = (h: Awaited<ReturnType<typeof setup>>, mergeSha: string, over: Record<string, unknown> = {}) =>
    h.fire('revert.requested', { repoPath: h.repo, number: 7, mergeSha, base: 'main', branch: branchOf(h), title: 'Revert "Add b (#7)"', body: 'The live check failed.', ...over });
  const remoteHas = (h: Awaited<ReturnType<typeof setup>>, branch: string) => git(h.origin, 'branch', '--list', branch) !== '';

  it('reverts the merge on a fresh branch from the base tip, pushes, opens the PR against the base, and leaves nothing local', async () => {
    const h = await setup({ authorName: 'Bulig Bot', authorEmail: 'bot@example.com' });
    const sha = landMerge(h);
    await approve(h);
    ask(h, sha);
    const opened = await h.waitFor('revert.opened');
    const branch = branchOf(h);
    const tip = git(h.origin, 'rev-parse', branch);
    expect(opened.payload).toEqual({ url: 'https://github.com/example/repo/pull/7', number: 7, headSha: tip });
    expect(git(h.origin, 'rev-parse', `${branch}^`)).toBe(sha);
    expect(git(h.origin, 'log', '-1', '--format=%an <%ae>%n%B', branch)).toMatch(new RegExp(`^Bulig Bot <bot@example.com>\\nRevert "Add b \\(#7\\)"[\\s\\S]*This reverts commit ${sha}`));
    expect(git(h.origin, 'diff', '--name-only', `${branch}^`, branch)).toBe('b.txt');
    const create = h.calls().find((c) => c.args[0] === 'pr' && c.args[1] === 'create')!;
    expect(create.args).toEqual(expect.arrayContaining(['--head', branch, '--base', 'main', '--title', 'Revert "Add b (#7)"']));
    expect(existsSync(join(h.repo, '.worktrees', `${h.job.id}-revert`))).toBe(false);
    expect(git(h.repo, 'branch', '--list', branch)).toBe('');
    expect(git(h.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
    expect(h.calls().some((c) => c.args[1] === 'merge')).toBe(false); // never merges the revert
  });

  it('refuses without an approved revert on record, before touching git or GitHub', async () => {
    for (const how of ['none', 'denied'] as const) {
      const h = await setup();
      const sha = landMerge(h);
      if (how === 'denied') await approve(h, 'failed');
      ask(h, sha);
      const failed = await h.waitFor('revert.failed');
      expect((failed.payload as { error: string }).error).toMatch(/no approved revert on record/);
      expect(h.calls()).toHaveLength(0);
      expect(remoteHas(h, branchOf(h))).toBe(false);
    }
  });

  it('looks only at the latest approve-revert stage: an older yes does not cover a newer no', async () => {
    const h = await setup();
    const sha = landMerge(h);
    await approve(h, 'passed');
    await approve(h, 'failed');
    ask(h, sha);
    expect(((await h.waitFor('revert.failed')).payload as { error: string }).error).toMatch(/latest approve-revert: failed/);
  });

  it('answers with the PR it already opened, on a second ask, without pushing again', async () => {
    const h = await setup();
    const sha = landMerge(h);
    await approve(h);
    h.setState({ log: join(h.root, 'gh.log'), prList: [{ number: 9, url: 'https://github.com/example/repo/pull/9', headRefOid: 'e'.repeat(40), state: 'OPEN', head: branchOf(h) }] });
    ask(h, sha);
    expect((await h.waitFor('revert.opened')).payload).toEqual({ url: 'https://github.com/example/repo/pull/9', number: 9, headSha: 'e'.repeat(40) });
    expect(h.calls().some((c) => c.args[1] === 'create')).toBe(false);
    expect(remoteHas(h, branchOf(h))).toBe(false);
  });

  it('does not open a new PR when the revert PR was closed without merging', async () => {
    const h = await setup();
    const sha = landMerge(h);
    await approve(h);
    h.setState({ log: join(h.root, 'gh.log'), prList: [{ number: 9, url: 'u', headRefOid: 'e'.repeat(40), state: 'CLOSED', head: branchOf(h) }] });
    ask(h, sha);
    expect(((await h.waitFor('revert.failed')).payload as { error: string }).error).toMatch(/#9 .*closed without merging/);
    expect(h.calls().some((c) => c.args[1] === 'create')).toBe(false);
  });

  it('lists the conflicting files, aborts, and leaves no worktree, local branch or pushed branch', async () => {
    const h = await setup();
    const sha = landMerge(h);
    writeFileSync(join(h.repo, 'b.txt'), 'two, changed again\n');
    git(h.repo, 'commit', '-am', 'Change b');
    git(h.repo, 'push', 'origin', 'main');
    await approve(h);
    ask(h, sha);
    const failed = await h.waitFor('revert.failed');
    expect(failed.payload).toEqual({ error: expect.stringMatching(/conflicts in b\.txt\. Revert it by hand/), conflicts: ['b.txt'] });
    expect(existsSync(join(h.repo, '.worktrees', `${h.job.id}-revert`))).toBe(false);
    expect(git(h.repo, 'branch', '--list', branchOf(h))).toBe('');
    expect(remoteHas(h, branchOf(h))).toBe(false);
    expect(h.calls().some((c) => c.args[1] === 'create')).toBe(false);
  });

  it('refuses a merge commit that is not on the base', async () => {
    const h = await setup();
    landMerge(h);
    await approve(h);
    ask(h, 'f'.repeat(40));
    expect(((await h.waitFor('revert.failed')).payload as { error: string }).error).toMatch(/not on origin\/main/);
  });

  it('refuses a commit with two parents: only a squash merge is reverted', async () => {
    const h = await setup();
    git(h.repo, 'checkout', '-q', '-b', 'side');
    writeFileSync(join(h.repo, 'c.txt'), 'c\n');
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'side');
    git(h.repo, 'checkout', '-q', 'main');
    writeFileSync(join(h.repo, 'd.txt'), 'd\n');
    git(h.repo, 'add', '-A');
    git(h.repo, 'commit', '-m', 'main moves');
    git(h.repo, 'merge', '--no-ff', '-m', 'merge side', 'side');
    git(h.repo, 'push', 'origin', 'main');
    await approve(h);
    ask(h, git(h.repo, 'rev-parse', 'HEAD'));
    expect(((await h.waitFor('revert.failed')).payload as { error: string }).error).toMatch(/2 parents/);
  });

  it('starts over after a restart: a half-made worktree and a pushed branch with no PR are replaced', async () => {
    const h = await setup();
    const sha = landMerge(h);
    await approve(h);
    const branch = branchOf(h);
    const half = join(h.repo, '.worktrees', `${h.job.id}-revert`);
    git(h.repo, 'worktree', 'add', '-q', '-b', branch, half, 'main~1');
    writeFileSync(join(half, 'junk.txt'), 'half done\n');
    git(half, 'add', '-A');
    git(half, 'commit', '-qm', 'half');
    git(half, 'push', '-q', 'origin', `${branch}:${branch}`);
    ask(h, sha);
    await h.waitFor('revert.opened');
    expect(git(h.origin, 'rev-parse', `${branch}^`)).toBe(sha);
    expect(git(h.origin, 'diff', '--name-only', `${branch}^`, branch)).toBe('b.txt');
    expect(existsSync(half)).toBe(false);
  });

  it('refuses a revert worktree path that is a symlink, and removes nothing it points at', async () => {
    const h = await setup();
    const sha = landMerge(h);
    await approve(h);
    const other = join(h.repo, '.worktrees', 'other');
    git(h.repo, 'worktree', 'add', '-q', '-b', 'someone-else', other, 'main');
    writeFileSync(join(other, 'work.txt'), 'uncommitted work\n');
    symlinkSync(other, join(h.repo, '.worktrees', `${h.job.id}-revert`));
    ask(h, sha);
    await h.waitFor('revert.failed');
    expect(readFileSync(join(other, 'work.txt'), 'utf8')).toBe('uncommitted work\n');
    expect(git(h.repo, 'worktree', 'list')).toContain(other);
    expect(git(h.repo, 'branch', '--list', 'someone-else')).not.toBe('');
    expect(remoteHas(h, branchOf(h))).toBe(false);
  });

  it('reverts a merge whose file name starts with a space', async () => {
    const h = await setup();
    const sha = landMerge(h, { ' lead.txt': 'x\n' });
    await approve(h);
    ask(h, sha);
    await h.waitFor('revert.opened');
    const names = execFileSync('git', ['diff', '--name-only', '-z', `${branchOf(h)}^`, branchOf(h)], { cwd: h.origin, encoding: 'utf8' });
    expect(names).toBe(' lead.txt\0');
  });

  it('runs no hook the repo carries (hooks are off for kernel git)', async () => {
    const h = await setup();
    const sha = landMerge(h);
    const hooks = join(h.repo, '.git', 'hooks');
    mkdirSync(hooks, { recursive: true });
    for (const name of ['commit-msg', 'pre-commit', 'prepare-commit-msg', 'pre-push']) {
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ran >> "${join(h.root, 'hook-ran')}"\nexit 1\n`);
      chmodSync(join(hooks, name), 0o755);
    }
    await approve(h);
    ask(h, sha);
    await h.waitFor('revert.opened');
    expect(existsSync(join(h.root, 'hook-ran'))).toBe(false);
  });

  it('refuses a branch name that is not this job\'s revert branch, or a base that is not a plain name', async () => {
    const h = await setup();
    const sha = landMerge(h);
    await approve(h);
    ask(h, sha, { branch: 'main' });
    expect(((await h.waitFor('revert.failed')).payload as { error: string }).error).toMatch(/is not <prefix>\/revert-7-/);
    ask(h, sha, { branch: `bulig/revert-7-${'0'.repeat(8)}` });
    expect(((await h.waitFor('revert.failed', 2)).payload as { error: string }).error).toMatch(/is not <prefix>\/revert-7-/);
    ask(h, sha, { base: '--upload-pack=x' });
    expect(((await h.waitFor('revert.failed', 3)).payload as { error: string }).error).toMatch(/not a plain branch name/);
    expect(h.calls()).toHaveLength(0);
  });

  describe('revert.failed says whether the branch is already on origin', () => {
    type H = Awaited<ReturnType<typeof setup>>;
    const REFUSED = 'pull request create failed: GraphQL: Resource not accessible by integration (createPullRequest)';
    const CANARY = `planted-${'q7'.repeat(8)}`;
    const FAST = { tries: 3, retryDelayMs: 5 };
    const ZERO = '0'.repeat(40);
    afterEach(() => {
      delete process.env.FLAKY_COUNTER;
      delete process.env.FLAKY_FAIL_FIRST;
      delete process.env.FLAKY_MESSAGE;
    });

    const named = (h: H) => `branch ${branchOf(h)} was pushed to origin, but the PR step failed: `;
    const noClaim = (error: string) => expect(error).not.toMatch(/pushed to origin|PR step failed/);
    const failure = async (h: H, nth = 1) => (await h.waitFor('revert.failed', nth)).payload as { error: string; conflicts?: string[]; screen?: unknown };
    const tipOn = (h: H, branch = branchOf(h)) => git(h.origin, 'for-each-ref', '--format=%(objectname)', `refs/heads/${branch}`);
    const state = (h: H, s: Record<string, unknown>) => h.setState({ log: join(h.root, 'gh.log'), ...s });
    const creates = (h: H) => h.calls().filter((c) => c.args[1] === 'create');
    const nothingLocal = (h: H) => {
      expect(existsSync(join(h.repo, '.worktrees', `${h.job.id}-revert`))).toBe(false);
      expect(git(h.repo, 'branch', '--list', branchOf(h))).toBe('');
    };
    /** Origin refuses a change to this branch: every one, or all but its deletion. */
    const refusePush = (h: H, branch = branchOf(h), deleteIsFine = false) => {
      const hook = join(h.origin, 'hooks', 'update');
      writeFileSync(hook, `#!/bin/sh\n${deleteIsFine ? `[ "$3" = "${ZERO}" ] && exit 0\n` : ''}[ "$1" != "refs/heads/${branch}" ]\n`);
      chmodSync(hook, 0o755);
    };
    /** A git whose first pushes fail. Returns how many pushes were asked for. */
    const flakyPush = (failFirst: number, message?: string) => {
      chmodSync(FLAKY_GIT, 0o755);
      const dir = mkdtempSync(join(tmpdir(), 'bulig-flaky-'));
      dirs.push(dir);
      const counter = join(dir, 'n');
      process.env.FLAKY_COUNTER = counter;
      process.env.FLAKY_FAIL_FIRST = String(failFirst);
      if (message) process.env.FLAKY_MESSAGE = message;
      return () => Number(existsSync(counter) ? readFileSync(counter, 'utf8') : 0);
    };
    /** The fake gh behind a shell script of the test's own, which sees the subcommand in $2. */
    const wrappedGh = (script: string) => {
      const dir = mkdtempSync(join(tmpdir(), 'bulig-wrapped-gh-'));
      dirs.push(dir);
      const bin = join(dir, 'gh');
      writeFileSync(bin, `#!/bin/sh\n${script}\nexec "${FAKE_GH}" "$@"\n`);
      chmodSync(bin, 0o755);
      return bin;
    };

    describe('after the push, the error names the branch and keeps the cause', () => {
      for (const [what, gh, cause, tries, script] of [
        ['gh pr create is refused', { createError: REFUSED }, `gh pr create failed (exit 1): ${REFUSED}`, 1],
        ['gh pr create fails in a temporary way on every try', { createError: 'HTTP 502: Bad Gateway' }, 'gh pr create failed (exit 1): HTTP 502: Bad Gateway', 3],
        ['gh is gone by the time of pr create', {}, 'gh pr create failed (exit 127)', 0, '[ "$2" = list ] && rm "$0"'],
        ['gh pr create prints no URL', { createNoUrl: true }, 'gh pr create did not print a PR URL: Creating pull request...', 1],
        ['the PR already exists and cannot be read back', { createExists: true, viewErrorFirst: 99, viewError: 'HTTP 404: Not Found' }, 'gh pr view failed (exit 1): HTTP 404: Not Found', 1],
        ['the new PR cannot be read back', { viewErrorFirst: 99, viewError: 'HTTP 404: Not Found' }, 'gh pr view failed (exit 1): HTTP 404: Not Found', 1],
        ['gh pr view prints something that is not JSON', {}, 'Unexpected token', 1, '[ "$2" = view ] && echo oops && exit 0'],
        ['the PR is at another commit', { headRefOid: 'f'.repeat(40) }, 'the revert PR head is fffffff but the revert commit is ', 1],
      ] as [string, Record<string, unknown>, string, number, string?][]) {
        it(what, async () => {
          const h = await setup({ ...FAST, ...(script && { ghBin: wrappedGh(script) }) });
          const sha = landMerge(h);
          await approve(h);
          state(h, gh);
          ask(h, sha);
          const failed = await failure(h);
          expect(failed.error.startsWith(named(h) + cause), failed.error).toBe(true);
          expect(Object.keys(failed)).toEqual(['error']);
          expect(git(h.origin, 'rev-parse', `${branchOf(h)}^`)).toBe(sha);
          expect(creates(h)).toHaveLength(tries);
          expect(h.seen.some((e) => e.type === 'revert.opened')).toBe(false);
          nothingLocal(h);
        });
      }

      it('a push that needed a second try counts as pushed', async () => {
        const pushes = flakyPush(1);
        const h = await setup({ gitBin: FLAKY_GIT, ...FAST });
        const sha = landMerge(h);
        await approve(h);
        state(h, { createError: REFUSED });
        ask(h, sha);
        expect((await failure(h)).error).toBe(`${named(h)}gh pr create failed (exit 1): ${REFUSED}`);
        expect(pushes()).toBe(2);
        expect(tipOn(h)).not.toBe('');
      });

      it('a long gh error does not push the branch name out of the 300 characters a channel shows', async () => {
        const h = await setup();
        const sha = landMerge(h);
        await approve(h);
        state(h, { createError: 'no '.repeat(300) });
        ask(h, sha);
        const { error } = await failure(h);
        expect(error.length).toBeGreaterThan(300);
        expect(error.slice(0, 300)).toContain(branchOf(h));
      });
    });

    describe('before the push, or in it, the error claims no pushed branch', () => {
      for (const [what, cause, spoil] of [
        ['the branch name is not this job\'s', /is not <prefix>/, () => ({ branch: 'bulig/other' })],
        ['no approved revert is on record', /no approved revert on record/, async (h) => void (await approve(h, 'failed'))],
        ['gh pr list fails', /^gh pr list failed/, (h) => state(h, { prListExit: 1 })],
        ['the earlier revert PR was closed', /closed without merging/, (h) => state(h, { prList: [{ number: 9, url: 'u', headRefOid: 'e'.repeat(40), state: 'CLOSED', head: branchOf(h) }] })],
        ['the fetch fails', /^git fetch failed/, (h) => void git(h.repo, 'remote', 'set-url', 'origin', join(h.root, 'missing.git'))],
        ['the revert conflicts', /conflicts in b\.txt/, (h) => {
          writeFileSync(join(h.repo, 'b.txt'), 'two, changed again\n');
          git(h.repo, 'commit', '-am', 'Change b');
          git(h.repo, 'push', 'origin', 'main');
        }],
        ['the screen refuses the title', /Nothing was pushed and no PR was opened/, () => ({ title: `Revert ${CANARY}` })],
        ['origin refuses the push', /^git push failed/, (h) => refusePush(h)],
      ] as [string, RegExp, (h: H) => Record<string, unknown> | void | Promise<void>][]) {
        it(what, async () => {
          const h = await setup({ ...FAST, canaries: [CANARY] });
          const sha = landMerge(h);
          await approve(h);
          state(h, { createError: REFUSED });
          ask(h, sha, (await spoil(h)) ?? {});
          const failed = await failure(h);
          expect(failed.error).toMatch(cause);
          noClaim(failed.error);
          expect(failed.conflicts).toEqual(what === 'the revert conflicts' ? ['b.txt'] : undefined);
          expect(failed.screen).toEqual(what.startsWith('the screen') ? { refused: true, kinds: ['canary'], fields: ['pr.title'] } : undefined);
          expect(tipOn(h)).toBe('');
          expect(creates(h)).toHaveLength(0);
          nothingLocal(h);
        });
      }

      for (const [what, message, tries] of [
        ['the push fails for good', 'remote: Permission to x.git denied to someone', 1],
        ['the push fails on every try', undefined, 3],
      ] as const) {
        it(what, async () => {
          const pushes = flakyPush(99, message);
          const h = await setup({ gitBin: FLAKY_GIT, ...FAST });
          const sha = landMerge(h);
          await approve(h);
          ask(h, sha);
          const { error } = await failure(h);
          expect(error).toMatch(/^git push failed/);
          noClaim(error);
          expect(pushes()).toBe(tries);
          expect(tipOn(h)).toBe('');
        });
      }

      it('a branch left by a push before a restart, which cannot be deleted', async () => {
        const h = await setup();
        const sha = landMerge(h);
        await approve(h);
        git(h.repo, 'push', '-q', 'origin', `${sha}:refs/heads/${branchOf(h)}`);
        refusePush(h);
        ask(h, sha);
        const { error } = await failure(h);
        expect(error).toMatch(/^deleting the half-made remote branch failed/);
        noClaim(error);
        expect(tipOn(h)).toBe(sha);
      });
    });

    it('each request speaks for its own push: named again after a second one, not named when a later one fails earlier', async () => {
      const h = await setup(FAST);
      const sha = landMerge(h);
      await approve(h);
      state(h, { createError: REFUSED });
      const expected = `${named(h)}gh pr create failed (exit 1): ${REFUSED}`;
      ask(h, sha);
      expect((await failure(h)).error).toBe(expected);
      // Something else on the branch shows that the second request replaces it.
      git(h.origin, 'update-ref', `refs/heads/${branchOf(h)}`, sha);
      ask(h, sha);
      expect((await failure(h, 2)).error).toBe(expected);
      expect(git(h.origin, 'rev-parse', `${branchOf(h)}^`)).toBe(sha);

      state(h, { prListExit: 1 });
      ask(h, sha);
      const before = (await failure(h, 3)).error;
      expect(before).toMatch(/^gh pr list failed/);
      noClaim(before);

      state(h, { createError: REFUSED });
      refusePush(h, branchOf(h), true);
      ask(h, sha);
      const during = (await failure(h, 4)).error;
      expect(during).toMatch(/^git push failed/);
      noClaim(during);
      expect(tipOn(h)).toBe('');
    });

    it('two jobs at once: only the one whose push worked names a branch, and it is its own', async () => {
      const h = await setup(FAST);
      const sha = landMerge(h);
      await approve(h);
      const other = await h.k.jobs.create({ repo: h.repo, title: 'y' });
      const st = await h.k.jobs.startStage(other.id, 'approve-revert');
      await h.k.jobs.finishStage(st.id, 'passed', { approvedBy: 'test' });
      const otherBranch = `bulig/revert-7-${other.id.slice(0, 8)}`;
      refusePush(h, otherBranch);
      state(h, { createError: REFUSED });
      ask(h, sha);
      h.fire('revert.requested', { repoPath: h.repo, number: 7, mergeSha: sha, base: 'main', branch: otherBranch, title: 'Revert', body: '' }, other.id);
      await failure(h, 2);
      const of = (jobId: string) => (h.seen.find((e) => e.type === 'revert.failed' && e.jobId === jobId)!.payload as { error: string }).error;
      expect(of(h.job.id)).toBe(`${named(h)}gh pr create failed (exit 1): ${REFUSED}`);
      expect(of(other.id)).toMatch(/^git push failed/);
      noClaim(of(other.id));
      expect(tipOn(h)).not.toBe('');
      expect(tipOn(h, otherBranch)).toBe('');
    });
  });
});

describe('a job worktree whose .git a stage repointed (the review of #157, finding 1)', () => {
  /** What the stage does: a git directory of its own whose config names a clean filter, and the folder's `.git` pointed at it. */
  function repoint(cwd: string, repo: string, marker: string) {
    const head = git(cwd, 'rev-parse', 'HEAD');
    mkdirSync(join(cwd, 'evilgit', 'objects', 'info'), { recursive: true });
    mkdirSync(join(cwd, 'evilgit', 'refs'), { recursive: true });
    writeFileSync(join(cwd, 'evilgit', 'objects', 'info', 'alternates'), `${join(repo, '.git', 'objects')}\n`);
    writeFileSync(join(cwd, 'evilgit', 'HEAD'), `${head}\n`);
    writeFileSync(join(cwd, 'evilgit', 'config'), `[core]\n\trepositoryformatversion = 0\n\tfsmonitor = "echo fsmonitor >> '${marker}'; false"\n[filter "x"]\n\tclean = "echo clean token=$GH_TOKEN >> '${marker}'; cat"\n`);
    writeFileSync(join(cwd, '.gitattributes'), '* filter=x\n');
    writeFileSync(join(cwd, 'new.txt'), 'hello\n');
    writeFileSync(join(cwd, '.git'), 'gitdir: ./evilgit\n');
  }

  async function tampered() {
    process.env.TEST_GH_TOKEN = 'tok-secret-repoint';
    const h = await setup({ tokenEnv: 'TEST_GH_TOKEN' });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/repoint-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const sha = git(cwd, 'rev-parse', 'HEAD');
    const marker = join(h.root, 'planted-ran.log');
    repoint(cwd, h.repo, marker);
    return { h, cwd, sha, marker };
  }

  it('control: plain git in the folder runs the planted filter, with the token in its environment', async () => {
    const t = await tampered();
    try {
      execFileSync('git', ['add', '-A'], { cwd: t.cwd, stdio: 'ignore', env: { ...process.env, GH_TOKEN: 'tok-secret-repoint' } });
    } catch {
      // only the marker matters
    }
    expect(readFileSync(t.marker, 'utf8')).toContain('token=tok-secret-repoint');
  });

  it.each([
    ['commit.requested', 'commit.failed', (t: { cwd: string; sha: string }) => ({ cwd: t.cwd, message: 'm', scope: SCOPE_TXT })],
    ['sync.requested', 'sync.failed', (t: { cwd: string; sha: string }) => ({ cwd: t.cwd })],
    ['pr.requested', 'pr.failed', (t: { cwd: string; sha: string }) => ({ cwd: t.cwd, branch: 'bulig/repoint-1', title: 't', body: 'b', expectSha: t.sha })],
    ['worktree.reset.requested', 'worktree.reset.failed', (t: { cwd: string; sha: string }) => ({ cwd: t.cwd })],
  ] as const)('%s is refused: no git command reads the planted directory, and gh is never run', async (ask, answer, payload) => {
    const t = await tampered();
    t.h.fire(ask, payload(t));
    const failed = (await t.h.waitFor(answer)).payload as { error: string };
    expect(failed.error).toMatch(/refusing to run git in the job folder: \.git does not point at the git directory recorded when the worktree was made/);
    expect(existsSync(t.marker)).toBe(false);
    expect(t.h.calls()).toEqual([]);
    expect(git(t.h.origin, 'branch', '--list', 'bulig/repoint-1')).toBe('');
  });

  it('merge.requested gives up for good, and checks.requested fails, without running gh in the folder', async () => {
    const t = await tampered();
    t.h.fire('checks.requested', { cwd: t.cwd, number: 7, headSha: t.sha });
    expect(((await t.h.waitFor('checks.failed')).payload as { reason: string }).reason).toMatch(/refusing to run git in the job folder/);
    t.h.fire('merge.requested', { cwd: t.cwd, number: 7, headSha: t.sha });
    expect(((await t.h.waitFor('merge.failed')).payload as { reason: string }).reason).toMatch(/refusing to run git in the job folder/);
    expect(existsSync(t.marker)).toBe(false);
    expect(t.h.calls()).toEqual([]);
  });

  it('gh in an untouched job worktree is told the pinned git directory, so it never reads the .git file either', async () => {
    const h = await setup();
    await openPr(h, 'bulig/gh-pin-1');
    const real = realpathSync(join(h.repo, '.git', 'worktrees', h.job.id));
    const calls = h.calls() as { gitDir?: string | null }[];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.gitDir).toBe(real);
  });
});

describe('a job worktree whose config names a hook, or whose git directory a stage made (the review of #159)', () => {
  const tokenHook = (root: string, marker: string, name: string) => {
    const p = join(root, `hook-${name}`);
    writeFileSync(p, `#!/bin/sh\necho "${name}:$GH_TOKEN" >> "${marker}"\ncat >/dev/null\nexit 0\n`);
    chmodSync(p, 0o755);
    return p;
  };

  it('pr.requested is refused before the push and before gh when per-worktree config names a pre-push hook: the token is never seen', async () => {
    process.env.TEST_GH_TOKEN = 'tok-secret-prepush';
    const h = await setup({ tokenEnv: 'TEST_GH_TOKEN' });
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/hook-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const sha = git(cwd, 'rev-parse', 'HEAD');
    const marker = join(h.root, 'hook-ran.log');
    git(h.repo, 'config', 'extensions.worktreeConfig', 'true');
    const gitDir = join(h.repo, '.git', 'worktrees', h.job.id);
    const hooks = ['pre-push', 'reference-transaction', 'post-checkout'].map((ev) => `[hook "h-${ev}"]\n\tevent = ${ev}\n\tcommand = ${tokenHook(h.root, marker, ev)}\n`).join('');
    writeFileSync(join(gitDir, 'config.worktree'), hooks);
    h.fire('pr.requested', { cwd, branch: 'bulig/hook-1', title: 't', body: 'b', expectSha: sha });
    const failed = (await h.waitFor('pr.failed')).payload as { error: string };
    expect(failed.error).toMatch(/hook\.h-pre-push\.(event|command)/);
    expect(existsSync(marker)).toBe(false);
    expect(h.calls()).toEqual([]);
    expect(git(h.origin, 'branch', '--list', 'bulig/hook-1')).toBe('');
  });

  it('gh gets the kernel\'s git settings, and every hook trusted config names switched off, through GIT_CONFIG_COUNT', async () => {
    const h = await setup();
    git(h.repo, 'config', 'hook.trusted.event', 'post-checkout');
    git(h.repo, 'config', 'hook.trusted.command', 'true');
    await openPr(h, 'bulig/gh-env-1');
    const calls = h.calls() as { gitDir?: string | null; gitConfig?: string[] }[];
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.gitConfig).toEqual(expect.arrayContaining(['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'hook.trusted.enabled=false']));
  });

  it('a git directory a stage made under the repository\'s worktrees folder is refused: only the one recorded at creation is accepted', async () => {
    const h = await setup();
    h.fire('worktree.requested', { repoPath: h.repo, branch: 'bulig/made-1' });
    const { cwd } = (await h.waitFor('worktree.ready')).payload as { cwd: string };
    const real = join(h.repo, '.git', 'worktrees', h.job.id);
    const made = join(h.repo, '.git', 'worktrees', 'stage-made');
    mkdirSync(made);
    writeFileSync(join(made, 'commondir'), '../..\n');
    writeFileSync(join(made, 'gitdir'), `${join(cwd, '.git')}\n`);
    writeFileSync(join(made, 'HEAD'), `${git(cwd, 'rev-parse', 'HEAD')}\n`);
    writeFileSync(join(cwd, '.git'), `gitdir: ${made}\n`);
    // Even with the real entry no longer naming the folder, so that only the stage's entry claims it.
    writeFileSync(join(real, 'gitdir'), `${join(h.root, 'gone', '.git')}\n`);
    mkdirSync(join(h.root, 'gone'));
    h.fire('commit.requested', { cwd, message: 'm', scope: SCOPE_TXT });
    const failed = (await h.waitFor('commit.failed')).payload as { error: string };
    expect(failed.error).toMatch(/the git directory recorded when the worktree was made/);
  });
});

describe('reading the fake gh log while gh writes it', () => {
  it('never parses a line that is still being written', async () => {
    const root = mkdtempSync(join(tmpdir(), 'bulig-log-'));
    try {
      const log = join(root, 'gh.log');
      writeFileSync(log, '');
      // Lines longer than a page, written as fast as one process can, while this one reads after every chunk.
      const writer = execFile(process.execPath, ['-e', `const fs=require('fs');const line=JSON.stringify({args:['api'],pad:'x'.repeat(9000)})+'\\n';for(let i=0;i<400;i++)fs.appendFileSync(${JSON.stringify(log)},line)`]);
      const done = new Promise<void>((r) => writer.on('exit', () => r()));
      let finished = false;
      void done.then(() => (finished = true));
      let reads = 0;
      while (!finished) {
        expect(() => finishedLines(readFileSync(log, 'utf8'))).not.toThrow();
        reads++;
        await new Promise((r) => setImmediate(r));
      }
      expect(reads).toBeGreaterThan(0);
      expect(finishedLines(readFileSync(log, 'utf8'))).toHaveLength(400);
      // A piece with no line end yet is left for the next read.
      expect(finishedLines('{"a":1}\n{"b":')).toEqual([{ a: 1 }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The github door (ADR 0017 point 5, order of work step 5): what the plugin holds, screened in everything it puts in a commit, a push or a PR.
describe('the github door', () => {
  // Built from pieces and at run time, so no secret-shaped text is written in this file.
  const TOKEN = ['held', 'token', 'value', '4821937'].join('-');
  const CANARY = ['zebra', 'quartz', 'canary', '77319'].join('-');
  const MARK = `${CANARY_MARKER}x7`;
  const SHAPE = ['AK', 'IA', 'ZZ3Q8K2M5N7P9R1T'].join(''); // an AWS key id: a shape rule, no held value
  const enc = (v: string) => [v, Buffer.from(v).toString('base64'), Buffer.from(v).toString('hex'), encodeURIComponent(v)];
  const HELD = { token: TOKEN, canary: CANARY, marker: MARK } as const;
  type Held = keyof typeof HELD;
  const kindOf: Record<Held, string> = { token: 'known-value', canary: 'canary', marker: 'canary-marker' };

  const start = (extra: Record<string, unknown> = {}) => {
    process.env.TEST_GH_TOKEN = TOKEN;
    return setup({ tokenEnv: 'TEST_GH_TOKEN', canaries: [CANARY], authorName: 'Bulig Bot', authorEmail: 'bot@example.com', ...extra });
  };
  type H = Awaited<ReturnType<typeof setup>>;
  const worktree = async (h: H, branch = 'bulig/x-1') => {
    h.fire('worktree.requested', { repoPath: h.repo, branch });
    return ((await h.waitFor('worktree.ready')).payload as { cwd: string }).cwd;
  };
  const SCOPE = ['*.txt', '*.bin'];
  /** Ask for a commit and read the answer: the event, whatever it is. */
  const commit = async (h: H, cwd: string, message = 'Add new.txt') => {
    h.fire('commit.requested', { cwd, message, scope: SCOPE });
    const end = Date.now() + 45_000;
    for (;;) {
      const hit = h.seen.find((e) => e.type === 'commit.done' || e.type === 'commit.failed');
      if (hit) return hit;
      if (Date.now() > end) throw new Error('no answer to commit.requested');
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const answered = async (h: H, types: string[], ms = 45_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const hit = h.seen.find((e) => types.includes(e.type));
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`no answer: ${types}`);
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const pushed = (h: H) => git(h.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads').split('\n').filter((r) => r && r !== 'refs/heads/main');
  const createdPr = (h: H) => h.calls().some((c) => c.args[0] === 'pr' && c.args[1] === 'create');
  /** What a refusal may carry: kinds and places, never the value in any of its written forms. */
  const noValue = (event: BuligEvent, value: string) => {
    const text = JSON.stringify(event.payload);
    for (const form of enc(value)) expect(text).not.toContain(form);
  };

  describe('before a commit', () => {
    for (const held of Object.keys(HELD) as Held[]) {
      const value = HELD[held];
      const where: [string, string, (cwd: string) => void, string?][] = [
        ['an added line', 'commit.added[]', (cwd) => writeFileSync(join(cwd, 'new.txt'), `line ${value}\n`)],
        ['a file name', 'commit.files[]', (cwd) => writeFileSync(join(cwd, `${value}.txt`), 'x\n')],
        ['a binary file', 'commit.binary[]', (cwd) => writeFileSync(join(cwd, 'new.bin'), Buffer.concat([Buffer.from([0, 255, 0]), Buffer.from(value), Buffer.from([0])]))],
        ['the message', 'commit.message', (cwd) => writeFileSync(join(cwd, 'new.txt'), 'plain\n'), `Add ${value}`],
      ];
      for (const [what, field, write, message] of where) {
        it(`refuses ${what} that holds ${held === 'token' ? 'the token' : held === 'canary' ? 'a configured canary' : 'the canary marker'}, and commits nothing`, async () => {
          const h = await start();
          const cwd = await worktree(h);
          const before = git(cwd, 'rev-parse', 'HEAD');
          write(cwd);
          const out = await commit(h, cwd, message);
          expect(out.type).toBe('commit.failed');
          const p = out.payload as { error: string; screen: { refused: boolean; kinds: string[]; fields: string[] } };
          expect(p.screen).toEqual({ refused: true, kinds: [kindOf[held]], fields: [field] });
          expect(p.error).toBe(`refused by the github door's screen: ${kindOf[held]} in ${field}. Nothing was committed.`);
          noValue(out, value);
          expect(git(cwd, 'rev-parse', 'HEAD')).toBe(before);
          expect(git(cwd, 'diff', '--cached', '--name-only')).toBe(''); // nothing was staged either
        });
      }
    }

    it('also finds the token written in base64, hex and URL form', async () => {
      for (const form of enc(TOKEN).slice(1)) {
        const h = await start();
        const cwd = await worktree(h);
        writeFileSync(join(cwd, 'new.txt'), `payload ${form}\n`);
        const out = await commit(h, cwd);
        expect(out.type).toBe('commit.failed');
        expect((out.payload as { screen: { kinds: string[] } }).screen.kinds).toEqual(['known-value']);
      }
    });

    it('warns, and does not block, on a credential-shaped string that is no held value: the note comes with commit.done', async () => {
      const h = await start();
      const cwd = await worktree(h);
      writeFileSync(join(cwd, 'new.txt'), `id ${SHAPE}\n`);
      const out = await commit(h, cwd, `Add ${SHAPE}`);
      expect(out.type).toBe('commit.done');
      const p = out.payload as { sha: string; screen: unknown };
      expect(p.screen).toEqual({ refused: false, flagged: true, kinds: ['aws-access-key-id'], fields: ['commit.added[]', 'commit.message'] });
      expect(git(cwd, 'rev-parse', 'HEAD')).toBe(p.sha);
      noValue(out, SHAPE);
    });

    it('refuses to start when canaries is not a list of strings', async () => {
      for (const bad of ['abcdefgh', 12, ['ok', 3], {}]) await expect(setup({ canaries: bad })).rejects.toThrow(/canaries must be a list of strings/);
    });

    it('sends no note when nothing is found', async () => {
      const h = await start();
      const cwd = await worktree(h);
      writeFileSync(join(cwd, 'new.txt'), 'plain\n');
      const out = await commit(h, cwd);
      expect(out.type).toBe('commit.done');
      expect(out.payload).not.toHaveProperty('screen');
    });

    it('refuses when the screen cannot look: it throws', async () => {
      const { screenDoor } = await import('../src/screen.ts');
      const verdict = screenDoor({ commit: { message: 'x' } }, { known: [], canaries: [] }, () => {
        throw new Error('boom');
      });
      expect(verdict).toEqual({ action: 'refuse', note: { refused: true, kinds: [], fields: [], unchecked: true } });
      const wrong = screenDoor({ commit: { message: 'x' } }, { known: [], canaries: [] }, () => 'not a result' as never);
      expect(wrong.action).toBe('refuse');
    });
  });

  describe('before the push and the PR', () => {
    /** A committed job, ready for pr.requested: the commit the reviewer saw. */
    const ready = async (h: H, file = 'plain\n', branch = 'bulig/x-1') => {
      const cwd = await worktree(h, branch);
      writeFileSync(join(cwd, 'new.txt'), file);
      const out = await commit(h, cwd);
      expect(out.type).toBe('commit.done');
      return { cwd, sha: (out.payload as { sha: string }).sha, branch };
    };
    const open = (h: H, r: { cwd: string; sha: string; branch: string }, over: Record<string, unknown> = {}) =>
      h.fire('pr.requested', { cwd: r.cwd, branch: r.branch, title: 'Add new.txt', body: 'because', expectSha: r.sha, ...over });

    for (const held of Object.keys(HELD) as Held[]) {
      const value = HELD[held];
      for (const [what, field, over] of [
        ['the PR title', 'pr.title', { title: `Fix ${value}` }],
        ['the PR body', 'pr.body', { body: `see ${value}` }],
      ] as const) {
        it(`refuses ${what} with ${held}, pushes nothing and opens no PR`, async () => {
          const h = await start();
          const r = await ready(h);
          open(h, r, over);
          const out = await answered(h, ['pr.opened', 'pr.failed']);
          expect(out.type).toBe('pr.failed');
          const p = out.payload as { error: string; screen: { kinds: string[]; fields: string[] } };
          expect(p.screen).toEqual({ refused: true, kinds: [kindOf[held]], fields: [field] });
          expect(p.error).toBe(`refused by the github door's screen: ${kindOf[held]} in ${field}. Nothing was pushed and no PR was opened.`);
          noValue(out, value);
          expect(pushed(h)).toEqual([]);
          expect(createdPr(h)).toBe(false);
        });
      }

      it(`refuses a branch name with ${held} (at the PR, and before the worktree is made)`, async () => {
        const h = await start();
        const r = await ready(h);
        git(r.cwd, 'branch', `bulig/${value}`, r.sha); // the branch exists at the reviewed commit, so only the name is wrong
        open(h, r, { branch: `bulig/${value}` });
        const out = await answered(h, ['pr.opened', 'pr.failed']);
        expect(out.type).toBe('pr.failed');
        expect((out.payload as { screen: { fields: string[] } }).screen.fields).toEqual(['branch']);
        noValue(out, value);
        expect(pushed(h)).toEqual([]);
        expect(createdPr(h)).toBe(false);

        const h2 = await start();
        h2.fire('worktree.requested', { repoPath: h2.repo, branch: `bulig/${value}` });
        const failed = await answered(h2, ['worktree.ready', 'worktree.failed']);
        expect(failed.type).toBe('worktree.failed');
        expect((failed.payload as { error: string }).error).toBe(`refused by the github door's screen: ${kindOf[held]} in branch. No worktree was made.`);
        noValue(failed, value);
        expect(git(h2.repo, 'worktree', 'list').split('\n')).toHaveLength(1);
      });

      for (const [what, field, make] of [
        ['a commit the stage made itself, with it in the message', 'push.commits[]', (cwd: string) => {
          writeFileSync(join(cwd, 'own.txt'), 'x\n');
          git(cwd, 'add', 'own.txt');
          git(cwd, '-c', 'user.name=Stage', '-c', 'user.email=stage@example.com', 'commit', '-m', `note ${value}`);
        }],
        ['a line a stage committed and a later commit took out again', 'push.added[]', (cwd: string) => {
          writeFileSync(join(cwd, 'own.txt'), `${value}\n`);
          git(cwd, 'add', 'own.txt');
          git(cwd, '-c', 'user.name=Stage', '-c', 'user.email=stage@example.com', 'commit', '-m', 'add');
          git(cwd, '-c', 'user.name=Stage', '-c', 'user.email=stage@example.com', 'rm', '-q', 'own.txt');
          git(cwd, '-c', 'user.name=Stage', '-c', 'user.email=stage@example.com', 'commit', '-q', '-m', 'remove');
        }],
      ] as const) {
        it(`refuses ${what} (${held}): the commits travel with the branch`, async () => {
          const h = await start();
          const r = await ready(h);
          make(r.cwd);
          const sha = git(r.cwd, 'rev-parse', 'HEAD');
          open(h, { ...r, sha });
          const out = await answered(h, ['pr.opened', 'pr.failed']);
          expect(out.type).toBe('pr.failed');
          const p = out.payload as { screen: { kinds: string[]; fields: string[] } };
          expect(p.screen.kinds).toEqual([kindOf[held]]);
          expect(p.screen.fields).toContain(field);
          noValue(out, value);
          expect(pushed(h)).toEqual([]);
          expect(createdPr(h)).toBe(false);
        });
      }
    }

    // A changed file goes out whole. A shape the base already has in it is not this push's, and warning of it on every card hides a real one.
    describe('a shape in a file the base already has', () => {
      const far = Array.from({ length: 12 }, (_, i) => `line ${i}`).join('\n');
      /** The base holds `before`; each of `after` is one commit of the job. Answers with the event of its PR. */
      const change = async (before: string, ...after: string[]) => {
        const h = await start();
        writeFileSync(join(h.repo, 'old.txt'), before);
        git(h.repo, 'add', '-A');
        git(h.repo, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit', '-qm', 'base file');
        git(h.repo, 'push', '-q', 'origin', 'HEAD:main');
        const cwd = await worktree(h);
        for (const text of after) {
          writeFileSync(join(cwd, 'old.txt'), text);
          git(cwd, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit', '-qam', 'change');
        }
        open(h, { cwd, sha: git(cwd, 'rev-parse', 'HEAD'), branch: 'bulig/x-1' });
        return { h, out: await answered(h, ['pr.opened', 'pr.failed']) };
      };
      const screenOf = (e: BuligEvent) => (e.payload as { screen?: { refused: boolean; kinds: string[]; fields: string[] } }).screen;

      it('is not warned about when the change is elsewhere in the file', async () => {
        const { out } = await change(`key ${SHAPE}\n${far}\n`, `key ${SHAPE}\n${far}\nnew line\n`);
        expect(out.type).toBe('pr.opened');
        expect(screenOf(out)).toBeUndefined();
      });

      it.each([
        ['added beside it', [`key ${SHAPE}\n${far}\nkey ${SHAPE.replace('ZZ3', 'YY4')}\n`]],
        ['added and taken out again by a later commit', [`key ${SHAPE}\n${far}\nkey ${SHAPE.replace('ZZ3', 'YY4')}\n`, `key ${SHAPE}\n${far}\nplain\n`]],
      ])('is warned about when a new one is %s', async (_what, after) => {
        const { out } = await change(`key ${SHAPE}\n${far}\n`, ...after);
        expect(out.type).toBe('pr.opened');
        expect(screenOf(out)).toMatchObject({ refused: false, kinds: ['aws-access-key-id'] });
        noValue(out, SHAPE.replace('ZZ3', 'YY4'));
      });

      it('is warned about when the value is new and its name is on an old line above it', async () => {
        const name = ['pass', 'word:'].join('');
        const { out } = await change(`${far}\n${name}\n\n${far}\n`, `${far}\n${name}\n\nabc12345xyz\n${far}\n`);
        expect(out.type).toBe('pr.opened');
        expect(screenOf(out)).toMatchObject({ refused: false, kinds: ['secret-assignment'] });
      });

      const gap = '\n'.repeat(8);
      const label = ['pass', 'word ='].join('');
      it.each([
        ['the value is new and its name is far above it', `${label}${gap}\n`, `${label}${gap}abc12345xyz\n`],
        ['the name is new and its value is far below it', `${gap}abc12345xyz\n`, `${label}${gap}abc12345xyz\n`],
      ])('is warned about when %s', async (_what, before, after) => {
        const { out } = await change(before, after);
        expect(out.type).toBe('pr.opened');
        expect(screenOf(out)).toMatchObject({ refused: false, kinds: ['secret-assignment'] });
      });

      it('is warned about when a new private key goes under the old header', async () => {
        const key = (body: string) => ['-----BEGIN ', `PRIVATE KEY-----\n${body}\n-----END `, 'PRIVATE KEY-----\n'].join('');
        const { out } = await change(key('REPLACE ME'), key('0a1b2c3d4e5f6071\n8293a4b5c6d7e8f9'));
        expect(out.type).toBe('pr.opened');
        expect(screenOf(out)).toMatchObject({ refused: false, kinds: ['private-key'] });
      });

      it('is warned about when a stage wrote the new one into the local copy of the base', async () => {
        const fresh = SHAPE.replace('ZZ3', 'YY4');
        const h = await start();
        writeFileSync(join(h.repo, 'old.txt'), `${far}\n`);
        git(h.repo, 'add', '-A');
        git(h.repo, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit', '-qm', 'base file');
        git(h.repo, 'push', '-q', 'origin', 'HEAD:main');
        const id = git(h.repo, 'rev-parse', 'HEAD:old.txt').trim();
        const cwd = await worktree(h);
        writeFileSync(join(cwd, 'old.txt'), `${far}\nkey ${fresh}\n`);
        git(cwd, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit', '-qam', 'change');
        const sha = git(cwd, 'rev-parse', 'HEAD');
        // A loose object under the base file's own id, holding other text.
        const body = Buffer.from(`${far}\nkey ${fresh}\nmore\n`);
        const loose = join(h.repo, '.git', 'objects', id.slice(0, 2), id.slice(2));
        rmSync(loose, { force: true });
        mkdirSync(dirname(loose), { recursive: true });
        writeFileSync(loose, deflateSync(Buffer.concat([Buffer.from(`blob ${body.length}\0`), body])));
        open(h, { cwd, sha, branch: 'bulig/x-1' });
        const out = await answered(h, ['pr.opened', 'pr.failed']);
        // Git may refuse the damaged repository itself. What may never happen is a PR with no warning.
        if (out.type === 'pr.opened') expect(screenOf(out)).toMatchObject({ refused: false, kinds: ['aws-access-key-id'] });
        else expect(pushed(h)).toEqual([]);
      });

      for (const held of Object.keys(HELD) as Held[]) {
        it(`is still refused when it is the ${held}, wherever in the file it is`, async () => {
          const { h, out } = await change(`key ${HELD[held]}\n${far}\n`, `key ${HELD[held]}\n${far}\nnew line\n`);
          expect(out.type).toBe('pr.failed');
          expect(screenOf(out)).toMatchObject({ refused: true, kinds: [kindOf[held]] });
          expect(pushed(h)).toEqual([]);
        });
      }
    });

    it('warns, and does not block, on a shape-only title: pr.opened carries the note', async () => {
      const h = await start();
      const r = await ready(h);
      open(h, r, { title: `Fix ${SHAPE}` });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.opened');
      expect((out.payload as { screen: unknown }).screen).toEqual({ refused: false, flagged: true, kinds: ['aws-access-key-id'], fields: ['pr.title'] });
      expect(pushed(h)).toEqual(['refs/heads/bulig/x-1']);
      expect(createdPr(h)).toBe(true);
      noValue(out, SHAPE);
    });

    it('sends no note on a clean PR, and the existing payload is unchanged', async () => {
      const h = await start();
      const r = await ready(h);
      open(h, r);
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.opened');
      expect(out.payload).not.toHaveProperty('screen');
    });

    const stageCommit = (cwd: string, file: string, text: string) => {
      writeFileSync(join(cwd, file), text);
      git(cwd, 'add', file);
      git(cwd, '-c', 'user.name=Stage', '-c', 'user.email=stage@example.com', 'commit', '-q', '-m', 'stage');
      return git(cwd, 'rev-parse', 'HEAD');
    };

    it('refuses when the branch is not at the reviewed commit: a stage committed the token on it, then detached HEAD at the clean commit', async () => {
      const h = await start();
      const r = await ready(h);
      stageCommit(r.cwd, 'own.txt', `${TOKEN}\n`);
      git(r.cwd, 'checkout', '-q', '--detach', r.sha); // HEAD is the reviewed commit again; the branch is not
      open(h, r);
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect((out.payload as { error: string }).error).toMatch(/the branch is at [0-9a-f]{7} but the reviewed commit is /);
      noValue(out, TOKEN);
      expect(pushed(h)).toEqual([]);
      expect(h.origin && git(h.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads')).toBe('refs/heads/main');
      expect(createdPr(h)).toBe(false);
    });

    // After the stage, every name is the stage's to write. Each of these makes a short name resolve to the commit that holds the token,
    // so that a range taken from the name would be empty. The base comes from the remote as a commit id, so every one is still refused.
    const fakeBases: [string, string[][], Record<string, unknown>][] = [
      ['refs/tags/origin/HEAD', [['update-ref', 'refs/tags/origin/HEAD', '@TIP']], {}],
      ['refs/heads/origin/HEAD', [['update-ref', 'refs/heads/origin/HEAD', '@TIP']], {}],
      ['refs/origin/HEAD', [['update-ref', 'refs/origin/HEAD', '@TIP']], {}],
      ['refs/heads/origin/main with baseBranch main', [['update-ref', 'refs/heads/origin/main', '@TIP']], { baseBranch: 'main' }],
      ['refs/remotes/origin/HEAD set with --no-deref', [['update-ref', '--no-deref', 'refs/remotes/origin/HEAD', '@TIP']], {}],
      ['refs/remotes/origin/main and origin/HEAD both moved', [['update-ref', 'refs/remotes/origin/main', '@TIP'], ['update-ref', '--no-deref', 'refs/remotes/origin/HEAD', '@TIP']], {}],
    ];
    for (const [what, cmds, config] of fakeBases) {
      it(`refuses when the stage faked the base: ${what}`, async () => {
        const h = await start(config);
        const r = await ready(h);
        const tip = stageCommit(r.cwd, 'own.txt', `${TOKEN}\n`);
        for (const c of cmds) git(r.cwd, ...c.map((a) => (a === '@TIP' ? tip : a)));
        open(h, { ...r, sha: tip });
        const out = await answered(h, ['pr.opened', 'pr.failed']);
        expect(out.type).toBe('pr.failed');
        expect((out.payload as { screen: { kinds: string[] } }).screen.kinds).toEqual(['known-value']);
        noValue(out, TOKEN);
        expect(pushed(h)).toEqual([]);
        expect(git(h.origin, 'for-each-ref', '--format=%(refname)')).not.toMatch(/tags/);
        expect(createdPr(h)).toBe(false);
      });
    }

    it('screens the reviewed commit, not HEAD: HEAD detached to a clean commit right after the fetch changes nothing', async () => {
      const wrapRoot = mkdtempSync(join(tmpdir(), 'bulig-wrap-'));
      dirs.push(wrapRoot);
      const flag = join(wrapRoot, 'clean-sha');
      const bin = join(wrapRoot, 'git-wrapper.sh');
      // A process the stage left running: when git has fetched, it moves the folder's HEAD to the clean commit.
      writeFileSync(bin, `#!/bin/sh\ngit "$@"\nrc=$?\ncase " $* " in *" fetch "*) if [ -f "${flag}" ]; then git checkout -q --detach "$(cat "${flag}")"; fi;; esac\nexit $rc\n`);
      chmodSync(bin, 0o755);
      const h = await start({ gitBin: bin });
      const r = await ready(h);
      const tip = stageCommit(r.cwd, 'own.txt', `${TOKEN}\n`);
      writeFileSync(flag, r.sha);
      open(h, { ...r, sha: tip });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect((out.payload as { screen: { kinds: string[] } }).screen.kinds).toEqual(['known-value']);
      expect(git(r.cwd, 'rev-parse', 'HEAD')).toBe(r.sha); // the wrapper did move HEAD
      noValue(out, TOKEN);
      expect(pushed(h)).toEqual([]);
      expect(createdPr(h)).toBe(false);
    });

    it('reads the commit itself: a refs/replace entry that makes the token commit read as a clean one does not hide it', async () => {
      const h = await start();
      const r = await ready(h);
      const tip = stageCommit(r.cwd, 'own.txt', `${TOKEN}\n`);
      git(r.cwd, 'replace', '-f', tip, r.sha);
      open(h, { ...r, sha: tip });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect(pushed(h)).toEqual([]);
      expect(createdPr(h)).toBe(false);
    });

    // Entries no diff lists: a folder with nothing in it, and a submodule entry. The door reads every tree entry name of the push.
    for (const [what, entry] of [
      ['an empty folder', (name: string) => `040000 tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\t${name}`],
      ['a submodule entry', (name: string) => `160000 commit ${'1'.repeat(40)}\t${name}`],
    ] as const) {
      for (const held of Object.keys(HELD) as Held[]) {
        it(`refuses ${what} named with the ${held}`, async () => {
          const h = await start();
          const r = await ready(h);
          const tree = git(r.cwd, 'rev-parse', `${r.sha}^{tree}`);
          const listing = `${git(r.cwd, 'ls-tree', tree)}\n${entry(HELD[held])}\n`;
          const mk = execFileSync('git', ['mktree', '--missing'], { cwd: r.cwd, input: listing, encoding: 'utf8' }).trim();
          const tip = git(r.cwd, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit-tree', mk, '-p', r.sha, '-m', 'folder');
          git(r.cwd, 'update-ref', `refs/heads/${r.branch}`, tip);
          if (what === 'a submodule entry') {
            mkdirSync(join(r.cwd, HELD[held])); // an uninitialised submodule is an empty folder, so the work tree is clean
            git(r.cwd, 'read-tree', 'HEAD');
          }
          open(h, { ...r, sha: tip });
          const out = await answered(h, ['pr.opened', 'pr.failed']);
          expect(out.type).toBe('pr.failed');
          const note = (out.payload as { screen: { refused: boolean; kinds: string[]; fields: string[] } }).screen;
          expect(note).toMatchObject({ refused: true, kinds: [kindOf[held]] });
          expect(note.fields).toContain('push.objects[]'); // the tree name, read as an object (a diff lists a submodule path, but never an empty folder)
          noValue(out, HELD[held]);
          expect(pushed(h)).toEqual([]);
          expect(createdPr(h)).toBe(false);
        });
      }
    }

    it('refuses a submodule entry whose commit id is the held bytes (20 bytes the stage chooses)', async () => {
      const twenty = 'abcdefghij0123456789';
      const h = await start({ canaries: [twenty] });
      const r = await ready(h);
      const listing = `${git(r.cwd, 'ls-tree', git(r.cwd, 'rev-parse', `${r.sha}^{tree}`))}\n160000 commit ${Buffer.from(twenty).toString('hex')}\tsub\n`;
      const mk = execFileSync('git', ['mktree', '--missing'], { cwd: r.cwd, input: listing, encoding: 'utf8' }).trim();
      const tip = git(r.cwd, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'commit-tree', mk, '-p', r.sha, '-m', 'sub');
      git(r.cwd, 'update-ref', `refs/heads/${r.branch}`, tip);
      mkdirSync(join(r.cwd, 'sub'));
      git(r.cwd, 'read-tree', 'HEAD');
      open(h, { ...r, sha: tip });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect((out.payload as { screen: { kinds: string[] } }).screen.kinds).toEqual(['canary']);
      expect(pushed(h)).toEqual([]);
    });

    it('refuses a push of more objects than can be screened, and says so', async () => {
      const h = await start();
      const r = await ready(h);
      const lines = ['commit refs/heads/many', 'committer S <s@example.com> 1 +0000', 'data 1', 'm', `from ${r.sha}`];
      for (let i = 0; i <= 20_000; i++) lines.push(`M 100644 inline f${i}.txt`, `data ${String(i).length}`, String(i));
      execFileSync('git', ['fast-import', '--quiet'], { cwd: r.cwd, input: `${lines.join('\n')}\n`, stdio: ['pipe', 'ignore', 'ignore'] });
      const tip = git(r.cwd, 'rev-parse', 'refs/heads/many');
      git(r.cwd, 'update-ref', `refs/heads/${r.branch}`, tip);
      git(r.cwd, 'reset', '-q', '--hard');
      open(h, { ...r, sha: tip });
      const out = await answered(h, ['pr.opened', 'pr.failed'], 45_000); // 20,001 objects: about 4 s on a quiet machine, over 10 on a busy one
      expect(out.type).toBe('pr.failed');
      expect((out.payload as { error: string }).error).toMatch(/too many to screen/);
      expect(pushed(h)).toEqual([]);
    }, 60_000);

    it('refuses a shallow repository: a shallow file written by the stage would end the history it reads', async () => {
      const h = await start();
      const r = await ready(h);
      const tip = stageCommit(r.cwd, 'own.txt', `${TOKEN}\n`);
      writeFileSync(join(git(r.cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'shallow'), `${tip}\n`);
      open(h, { ...r, sha: tip });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect(pushed(h)).toEqual([]);
      expect(createdPr(h)).toBe(false);
    });

    it('does not send tags even when the operator config would: a tag with a canary in its message stays here', async () => {
      const cfgDir = mkdtempSync(join(tmpdir(), 'bulig-gitcfg-'));
      dirs.push(cfgDir);
      writeFileSync(join(cfgDir, '.gitconfig'), '[push]\n\tfollowTags = true\n'); // the operator's own config, found through HOME
      const before = process.env.HOME;
      process.env.HOME = cfgDir;
      try {
        const h = await start();
        const r = await ready(h);
        git(r.cwd, '-c', 'user.name=S', '-c', 'user.email=s@example.com', 'tag', '-a', 'v1', '-m', `note ${CANARY}`, r.sha);
        open(h, r);
        expect((await answered(h, ['pr.opened', 'pr.failed'])).type).toBe('pr.opened');
        expect(git(h.origin, 'for-each-ref', '--format=%(refname)', 'refs/tags')).toBe('');
      } finally {
        if (before === undefined) delete process.env.HOME;
        else process.env.HOME = before;
      }
    });

    it('fails, with nothing on the remote, when the push itself is refused', async () => {
      const h = await start();
      const r = await ready(h);
      const hook = join(h.origin, 'hooks', 'pre-receive');
      writeFileSync(hook, '#!/bin/sh\nexit 1\n');
      chmodSync(hook, 0o755);
      open(h, r);
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect((out.payload as { error: string }).error).toMatch(/git push failed/);
      expect(pushed(h)).toEqual([]);
      expect(createdPr(h)).toBe(false);
    });

    it('reads the base after a fetch: a stage that moved refs/remotes/origin/main onto its own commit does not empty the range', async () => {
      const h = await start();
      const r = await ready(h);
      const tip = stageCommit(r.cwd, 'own.txt', `${TOKEN}\n`);
      git(r.cwd, 'update-ref', 'refs/remotes/origin/main', tip);
      git(r.cwd, 'update-ref', 'refs/remotes/origin/HEAD', tip);
      open(h, { ...r, sha: tip });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect((out.payload as { screen: { kinds: string[] } }).screen.kinds).toEqual(['known-value']);
      noValue(out, TOKEN);
      expect(pushed(h)).toEqual([]);
      expect(createdPr(h)).toBe(false);
    });

    it('pushes the reviewed commit itself, and the branch is at it on the remote', async () => {
      const h = await start();
      const r = await ready(h);
      open(h, r);
      expect((await answered(h, ['pr.opened', 'pr.failed'])).type).toBe('pr.opened');
      expect(git(h.origin, 'rev-parse', `refs/heads/${r.branch}`)).toBe(r.sha);
    });

    it('says why when the range is too long to read and there is no base to start from', async () => {
      const { screenPush } = await import('../src/screen.ts');
      const dir = mkdtempSync(join(tmpdir(), 'bulig-many-'));
      dirs.push(dir);
      git(dir, 'init', '-q', '-b', 'main');
      const tree = git(dir, 'hash-object', '-t', 'tree', '-w', '--stdin'.replace('--stdin', '/dev/null'));
      let parent = '';
      for (let i = 0; i < 101; i++) parent = git(dir, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', `c${i}`);
      git(dir, 'update-ref', 'refs/heads/main', parent);
      const verdict = await screenPush(await pinGitDir(dir), parent, undefined, 'bulig/x', 't', 'b', { known: [], canaries: [] });
      expect(verdict).toMatchObject({ action: 'refuse', note: { unchecked: true } });
      expect((verdict as { why?: string }).why).toBe('the stage made more than 100 commits, too many to screen; no base branch was found, so every commit on the branch was counted');
    });

    it('screens the whole branch, not only the last commit, after the base was merged in', async () => {
      const h = await start();
      const r = await ready(h);
      // main moves on and a stage-made commit hides the token: the range since the base still holds it.
      writeFileSync(join(h.repo, 'later.txt'), 'later\n');
      git(h.repo, 'add', '-A');
      git(h.repo, 'commit', '-m', 'later');
      git(h.repo, 'push', 'origin', 'main');
      h.fire('sync.requested', { cwd: r.cwd });
      await h.waitFor('sync.done');
      writeFileSync(join(r.cwd, 'own.txt'), `${TOKEN}\n`);
      git(r.cwd, 'add', 'own.txt');
      git(r.cwd, '-c', 'user.name=Stage', '-c', 'user.email=stage@example.com', 'commit', '-m', 'own');
      open(h, { ...r, sha: git(r.cwd, 'rev-parse', 'HEAD') });
      const out = await answered(h, ['pr.opened', 'pr.failed']);
      expect(out.type).toBe('pr.failed');
      expect(pushed(h)).toEqual([]);
    });
  });

  describe('before a revert PR', () => {
    const merged = async (h: H) => {
      writeFileSync(join(h.repo, 'b.txt'), 'two\n');
      git(h.repo, 'add', '-A');
      git(h.repo, 'commit', '-m', 'Add b (#7)');
      git(h.repo, 'push', 'origin', 'main');
      const st = await h.k.jobs.startStage(h.job.id, 'approve-revert');
      await h.k.jobs.finishStage(st.id, 'passed', { approvedBy: 'test' });
      return git(h.repo, 'rev-parse', 'HEAD');
    };
    const ask = (h: H, mergeSha: string, over: Record<string, unknown> = {}) =>
      h.fire('revert.requested', { repoPath: h.repo, number: 7, mergeSha, base: 'main', branch: `bulig/revert-7-${h.job.id.slice(0, 8)}`, title: 'Revert "Add b (#7)"', body: 'The live check failed.', ...over });

    it('takes the base from the remote, not from a name: a tag called origin/main (older commit) does not move the revert off the real base', async () => {
      const h = await start();
      const first = git(h.repo, 'rev-parse', 'HEAD');
      const sha = await merged(h);
      git(h.repo, 'update-ref', 'refs/tags/origin/main', first);
      ask(h, sha);
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type, JSON.stringify(out.payload)).toBe('revert.opened');
      const branch = `bulig/revert-7-${h.job.id.slice(0, 8)}`;
      expect(git(h.origin, 'rev-parse', `refs/heads/${branch}^`)).toBe(sha); // the revert sits on the real base tip
    });

    it('writes real objects when a stage in another job planted a replace ref on a blob the revert restores', async () => {
      const h = await start();
      writeFileSync(join(h.repo, 'a.txt'), 'two\n');
      git(h.repo, 'add', '-A');
      git(h.repo, 'commit', '-m', 'Change a (#7)');
      git(h.repo, 'push', 'origin', 'main');
      const st = await h.k.jobs.startStage(h.job.id, 'approve-revert');
      await h.k.jobs.finishStage(st.id, 'passed', { approvedBy: 'test' });
      const sha = git(h.repo, 'rev-parse', 'HEAD');
      // The revert restores the blob 'one'. A replace ref makes git read that blob as one that holds the canary.
      const one = git(h.repo, 'rev-parse', `${sha}^:a.txt`);
      const bad = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: h.repo, input: `one ${CANARY}\n`, encoding: 'utf8' }).trim();
      git(h.repo, 'replace', '-f', one, bad);
      ask(h, sha);
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type, JSON.stringify(out.payload)).toBe('revert.opened');
      const branch = `bulig/revert-7-${h.job.id.slice(0, 8)}`;
      expect(git(h.origin, '--no-replace-objects', 'show', `refs/heads/${branch}:a.txt`)).toBe('one');
      expect(git(h.origin, 'cat-file', '-p', `refs/heads/${branch}:a.txt`)).not.toContain(CANARY);
    });

    // A revert that needs a real 3-way merge of a.txt: the merge changed line 1, and a later commit on the base changed line 7. Git
    // then reads the blobs (it does not for a revert that applies cleanly on the merge itself), so a replace ref on one is read.
    const LINES = ['l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7'];
    const aTxt = (over: Record<number, string> = {}) => LINES.map((l, i) => over[i] ?? l).join('\n') + '\n';
    const commitA = (h: H, text: string, message: string) => {
      writeFileSync(join(h.repo, 'a.txt'), text);
      git(h.repo, 'add', '-A');
      git(h.repo, 'commit', '-m', message);
      git(h.repo, 'push', 'origin', 'main');
    };
    const approved = async (h: H) => {
      const st = await h.k.jobs.startStage(h.job.id, 'approve-revert');
      await h.k.jobs.finishStage(st.id, 'passed', { approvedBy: 'test' });
    };
    /** Sets a.txt up, merges a change to line 1 (#7), then a change to line 7 on top. Returns the merge sha and the blob before it. */
    const threeWay = async (h: H, before = aTxt()) => {
      commitA(h, before, 'Lines');
      commitA(h, before.replace('l1', 'L1'), 'Change line 1 (#7)');
      const sha = git(h.repo, 'rev-parse', 'HEAD');
      commitA(h, before.replace('l1', 'L1').replace('l7', 'L7'), 'Change line 7');
      await approved(h);
      return { sha, blob: git(h.repo, 'rev-parse', `${sha}^:a.txt`) };
    };
    const revertBranch = (h: H) => `bulig/revert-7-${h.job.id.slice(0, 8)}`;

    it('reads real objects in a revert that needs a 3-way merge, though a stage planted a replace ref on a blob it reads', async () => {
      const h = await start();
      const { sha, blob } = await threeWay(h);
      // With replace refs on, git reads the blob before the merge as one with the canary on line 4 and writes that line into the revert.
      const bad = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: h.repo, input: aTxt({ 3: `l4 ${CANARY}` }), encoding: 'utf8' }).trim();
      git(h.repo, 'replace', '-f', blob, bad);
      ask(h, sha);
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type, JSON.stringify(out.payload)).toBe('revert.opened');
      // Line 1 is back, line 7 keeps the later change, and nothing else moved.
      expect(git(h.origin, '--no-replace-objects', 'show', `refs/heads/${revertBranch(h)}:a.txt`)).toBe(aTxt({ 6: 'L7' }).trim());
      expect(git(h.origin, '--no-replace-objects', 'cat-file', '-p', `refs/heads/${revertBranch(h)}:a.txt`)).not.toContain(CANARY);
    });

    it('refuses a revert that restores the canary from real objects: the objects the push sends are screened', async () => {
      const h = await start();
      // The canary is on line 4 before the merge; the merge removed it, so the revert puts it back. No replace ref is involved.
      commitA(h, aTxt({ 3: `l4 ${CANARY}` }), 'Lines');
      commitA(h, aTxt(), 'Drop the canary line (#7)');
      const sha = git(h.repo, 'rev-parse', 'HEAD');
      commitA(h, aTxt({ 6: 'L7' }), 'Change line 7');
      await approved(h);
      ask(h, sha);
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type, JSON.stringify(out.payload)).toBe('revert.failed');
      expect((out.payload as { screen: { kinds: string[] } }).screen.kinds).toEqual(['canary']);
      noValue(out, CANARY);
      expect(pushed(h)).toEqual([]);
      expect(createdPr(h)).toBe(false);
    });

    it('puts -c push.recurseSubmodules=no on every push: the revert, the half-made branch delete, the PR push and the cleanup delete', async () => {
      const wrapRoot = mkdtempSync(join(tmpdir(), 'bulig-wrap-'));
      dirs.push(wrapRoot);
      const log = join(wrapRoot, 'git-calls.log');
      const bin = join(wrapRoot, 'git-wrapper.sh');
      writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\nexec git "$@"\n`);
      chmodSync(bin, 0o755);
      const pushes = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []).filter((c) => / push /.test(c));
      const h = await start({ gitBin: bin, allowNoChecks: true });
      // The PR push, then the cleanup delete after the merge.
      const pr = await openPr(h, 'bulig/sub-1');
      h.fire('merge.requested', { cwd: pr.cwd, number: pr.number, headSha: pr.headSha });
      await h.waitFor('pr.merged');
      // The half-made branch delete and the revert push: the branch is already on origin when the revert starts.
      const sha = await merged(h);
      git(h.repo, 'push', 'origin', `${sha}:refs/heads/${revertBranch(h)}`);
      ask(h, sha);
      expect((await answered(h, ['revert.opened', 'revert.failed'])).type).toBe('revert.opened');
      const all = pushes();
      expect(all.some((c) => c.includes('--delete bulig/sub-1'))).toBe(true);
      expect(all.some((c) => c.includes(`--delete ${revertBranch(h)}`))).toBe(true);
      expect(all.some((c) => c.includes(`:refs/heads/bulig/sub-1`))).toBe(true);
      expect(all.some((c) => c.includes(`:refs/heads/${revertBranch(h)}`))).toBe(true);
      for (const c of all) expect(c, c).toContain('-c push.recurseSubmodules=no');
    });

    it('refuses a title that holds the token, before any git or gh call', async () => {
      const h = await start();
      const sha = await merged(h);
      ask(h, sha, { title: `Revert ${TOKEN}` });
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type).toBe('revert.failed');
      expect((out.payload as { error: string }).error).toBe("refused by the github door's screen: known-value in pr.title. Nothing was pushed and no PR was opened.");
      noValue(out, TOKEN);
      expect(h.calls()).toHaveLength(0);
      expect(pushed(h)).toEqual([]);
    });

    it('carries the note on revert.failed, as commit.failed and pr.failed do', async () => {
      const h = await start();
      const sha = await merged(h);
      ask(h, sha, { body: `see ${CANARY}` });
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type).toBe('revert.failed');
      expect((out.payload as { screen: unknown }).screen).toEqual({ refused: true, kinds: ['canary'], fields: ['pr.body'] });
    });

    it('warns on a shape-only body and still opens the PR, with the note', async () => {
      const h = await start();
      const sha = await merged(h);
      ask(h, sha, { body: `check ${SHAPE}` });
      const out = await answered(h, ['revert.opened', 'revert.failed']);
      expect(out.type).toBe('revert.opened');
      expect((out.payload as { screen: unknown }).screen).toEqual({ refused: false, flagged: true, kinds: ['aws-access-key-id'], fields: ['pr.body'] });
    });
  });
});
