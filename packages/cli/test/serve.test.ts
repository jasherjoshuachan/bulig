import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTelegramChannel } from '@bulig/channel-telegram';
import { parseConfig as parseMonitorConfig } from '@bulig/monitor';
import { SqliteStore, StoreFatalError, type Store, type StoreTx } from '@bulig/core';
import pipeline from '@bulig/pipeline-dev';
import { definePlugin, type Plugin } from '@bulig/plugin-sdk';
import { loadConfig, runCli, type Io } from '../src/index.ts';
import { assertEyesWiring } from '../src/commands.ts';
import { relay, type Loss } from '../../../packages/core/test/pg-relay.ts';
import { describePg, freeze, queryRows, usePgServer } from '../../../packages/core/test/pg-throwaway.ts';
import { FakeTelegram, until } from '../../../plugins/channel-telegram/test/fake-telegram.ts';

const CHAT = 5150;
const OWNER = 7001;
const TOKEN_ENV = 'TEST_SERVE_TG_TOKEN';
const dirs: string[] = [];
const fakes: FakeTelegram[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const f of fakes.splice(0)) await f.stop();
  for (const srv of servers.splice(0)) await new Promise<void>((r) => srv.close(() => r()));
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  delete process.env[TOKEN_ENV];
});

/** Stands in for worker-claude-code. `hangOn` never answers that stage, like a process that dies mid-stage. */
function fakeWorker(hangOn?: string, onStop?: () => void): Plugin {
  const replies: Record<string, string> = {
    plan: 'The plan\n\nSCOPE:\n- src/multiply.js\n- test/multiply.test.js',
    critique: 'The critique',
    build: 'built',
    test: 'tests ran\nVERDICT: PASS',
    review: 'looks fine\nVERDICT: PASS',
    docs: 'docs done',
  };
  return definePlugin({
    manifest: { name: 'worker-claude-code', version: '0.1.0', sdk: '1', description: 'fake', subscribes: ['stage.requested'], emits: ['stage.completed'] },
    register(ctx) {
      ctx.on('stage.requested', (e) => {
        const stage = (e.payload as { stage: string }).stage;
        if (stage === hangOn) return;
        ctx.emit('stage.completed', { stage, result: replies[stage] ?? 'ok', costUsd: 0.01, sessionId: `s-${stage}` }, e.jobId);
      });
    },
    stop() {
      onStop?.();
    },
  });
}

function fakeGithub(): Plugin {
  return definePlugin({
    manifest: {
      name: 'github',
      version: '0.1.0',
      sdk: '1',
      description: 'fake',
      subscribes: ['worktree.requested', 'worktree.reset.requested', 'commit.requested', 'sync.requested', 'pr.requested', 'checks.requested', 'merge.requested'],
      emits: ['worktree.ready', 'worktree.reset.done', 'commit.done', 'sync.done', 'pr.opened', 'checks.passed', 'pr.merged'],
    },
    register(ctx) {
      ctx.on('worktree.requested', (e) => ctx.emit('worktree.ready', { cwd: `/fake/wt/${e.jobId}`, branch: (e.payload as { branch: string }).branch }, e.jobId));
      ctx.on('worktree.reset.requested', (e) => ctx.emit('worktree.reset.done', e.payload, e.jobId));
      ctx.on('commit.requested', (e) => ctx.emit('commit.done', { sha: 'abc1234', base: 'def5678' }, e.jobId));
      ctx.on('sync.requested', (e) => ctx.emit('sync.done', { merged: false, base: 'def5678' }, e.jobId));
      ctx.on('pr.requested', (e) => ctx.emit('pr.opened', { url: 'https://example.test/pull/1', number: 1, headSha: 'abc1234' }, e.jobId));
      ctx.on('checks.requested', (e) => ctx.emit('checks.passed', { count: 1 }, e.jobId));
      ctx.on('merge.requested', (e) => ctx.emit('pr.merged', { number: 1 }, e.jobId));
    },
  });
}

async function world(over: { enabled?: string[]; token?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'bulig-serve-'));
  dirs.push(root);
  const cwd = join(root, 'work');
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  for (const d of [cwd, home, repo]) mkdirSync(d);
  const fake = await new FakeTelegram().start();
  fakes.push(fake);
  if (over.token !== false) process.env[TOKEN_ENV] = fake.token;
  const dbPath = join(root, 'db', 'bulig.sqlite');
  writeFileSync(
    join(cwd, 'bulig.config.json'),
    JSON.stringify({
      dbPath,
      enabled: over.enabled ?? ['channel-telegram', 'worker-claude-code', 'github', 'pipeline-dev'],
      grants: { 'channel-telegram': ['channel.send:telegram', 'approval.grant'], 'pipeline-dev': ['merge.request', 'jobs.write'] },
      pluginConfig: { 'channel-telegram': { tokenEnv: TOKEN_ENV, allowedChatIds: [CHAT], allowedUserIds: [OWNER], repos: { app: repo }, apiBase: fake.apiBase, pollTimeoutSec: 0 } },
    }),
  );
  return { root, cwd, home, repo, fake, dbPath };
}

/** Start `bulig serve` and hand back a way to stop it with a signal-like call. */
function serve(w: Awaited<ReturnType<typeof world>>, plugins: Plugin[], extra: Partial<Io> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  let stop: () => void = () => {};
  const io: Io = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    cwd: w.cwd,
    home: w.home,
    onStop(fn) {
      stop = fn;
      return () => {};
    },
    servePlugins: plugins,
    ...extra,
  };
  const done = runCli(['serve'], io);
  return { out, err, done, stop: () => stop() };
}

const approvalMessage = (fake: FakeTelegram, kind: string) =>
  fake.of('sendMessage').find((c) => String(c.params.text).includes(`approval needed: ${kind}`))?.params;

async function tapApprove(fake: FakeTelegram, kind: string) {
  // Several stages with real git run before a card. On a busy machine beside the whole suite that has passed the usual 5 seconds.
  await until(() => approvalMessage(fake, kind) !== undefined, `${kind} approval message`, 20_000);
  const m = approvalMessage(fake, kind)!;
  const data = m.reply_markup.inline_keyboard[0][0].callback_data as string;
  fake.press(CHAT, m.__id, m.text, data, { id: OWNER, username: 'owner' });
}

describe('bulig serve', () => {
  it('drives one job from /dev to pr.merged purely through Telegram', async () => {
    const w = await world();
    const s = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline]);
    await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');

    w.fake.say(CHAT, '/dev app Add multiply function\nAdd src/multiply.js exporting multiply(a,b).', OWNER);
    await tapApprove(w.fake, 'plan');
    await tapApprove(w.fake, 'merge');
    await until(() => w.fake.texts(CHAT).some((t) => t.endsWith('job done')), 'job done line', 20_000);

    const texts = w.fake.texts(CHAT);
    const at = (needle: string) => texts.findIndex((t) => t.includes(needle));
    for (const needle of ['started: Add multiply function', 'plan finished', 'approval needed: plan', 'build finished', 'test finished: PASS', 'review finished: PASS', 'PR opened: https://example.test/pull/1', 'approval needed: merge', 'PR merged (#1)', 'job done']) {
      expect(at(needle), needle).toBeGreaterThanOrEqual(0);
    }
    expect(at('PR opened')).toBeLessThan(at('approval needed: merge'));
    expect(at('PR merged')).toBeLessThan(at('job done'));

    const events = new SqliteStore(w.dbPath);
    const job = (await events.listJobs())[0]!;
    expect(job).toMatchObject({ title: 'Add multiply function', body: 'Add src/multiply.js exporting multiply(a,b).', status: 'done' });
    const types = (await events.eventsForJob(job.id)).map((e) => e.type);
    expect(types).toContain('pr.merged');
    expect(types.filter((t) => t === 'approval.granted')).toHaveLength(2);
    await events.close();

    s.stop();
    expect(await s.done).toBe(0);
    expect(s.err).toEqual([]);
  });

  it('holds the database lock while it runs and lets go when it stops', async () => {
    const w = await world();
    const s = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline]);
    await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');
    expect(existsSync(`${w.dbPath}.lock`)).toBe(true);

    const second = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline]);
    expect(await second.done).toBe(1);
    expect(second.err.join('\n')).toMatch(/Another bulig process/);

    s.stop();
    expect(await s.done).toBe(0);
    expect(existsSync(`${w.dbPath}.lock`)).toBe(false);
  });

  it('picks up a job that was in flight when the last serve stopped', async () => {
    const w = await world();
    const first = serve(w, [createTelegramChannel(), fakeWorker('critique'), fakeGithub(), pipeline]);
    await until(() => first.out.some((l) => l.includes('serving')), 'first serve');
    w.fake.say(CHAT, '/dev app Survive a restart', OWNER);
    await until(() => w.fake.texts(CHAT).some((t) => t.includes('plan finished')), 'plan finished');
    first.stop();
    expect(await first.done).toBe(0);
    expect(approvalMessage(w.fake, 'plan')).toBeUndefined();

    const second = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline]);
    await until(() => approvalMessage(w.fake, 'plan') !== undefined, 'plan approval after resume');
    second.stop();
    expect(await second.done).toBe(0);
    const store = new SqliteStore(w.dbPath);
    expect(await store.listJobs()).toHaveLength(1);
    await store.close();
  });

  it('stops the workers and exits non-zero when the executor lease is lost, so a supervisor restarts it', async () => {
    const w = await world();
    let stopped = 0;
    // From the first renewal on, the store says the lease is no longer this kernel's.
    let refuse = false;
    const openStore = (dbPath: string) => {
      const real = new SqliteStore(dbPath);
      const wrapped = Object.create(real) as SqliteStore;
      Object.assign(wrapped, {
        transaction: real.transaction.bind(real),
        close: real.close.bind(real),
        abort: real.abort?.bind(real),
        schemaVersion: real.schemaVersion.bind(real),
        acquireLease: real.acquireLease.bind(real),
        releaseLease: real.releaseLease.bind(real),
        renewLease: (h: string, g: number, t: number) => (refuse ? Promise.resolve(false) : real.renewLease(h, g, t)),
      });
      return wrapped;
    };
    const s = serve(w, [createTelegramChannel(), fakeWorker(undefined, () => void stopped++), fakeGithub(), pipeline], { openStore, lease: { ttlMs: 1_000, heartbeatMs: 100 } });
    await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');
    expect(stopped).toBe(0);
    refuse = true;
    // No Ctrl-C here: serve must end by itself.
    expect(await s.done).toBe(1);
    expect(stopped).toBe(1);
    expect(s.err.filter((l) => /lost the executor lease/.test(l))).toHaveLength(1);
    expect(s.out.some((l) => /stopping\. Unfinished jobs/.test(l))).toBe(false);
    expect(existsSync(`${w.dbPath}.lock`)).toBe(false);
  });

  it("asks the store for the config's lease, and for the usual 30 s when the config has none", async () => {
    for (const [lease, want] of [[{ ttlMs: 120_000, heartbeatMs: 30_000 }, 120_000], [undefined, 30_000]] as const) {
      const w = await world();
      if (lease) {
        const file = join(w.cwd, 'bulig.config.json');
        writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), lease }));
      }
      const asked: number[] = [];
      const openStore = (dbPath: string) => {
        const store = new SqliteStore(dbPath);
        const acquire = store.acquireLease.bind(store);
        store.acquireLease = (h, t) => (asked.push(t), acquire(h, t));
        return store;
      };
      const s = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline], { openStore });
      await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');
      s.stop();
      expect(await s.done).toBe(0);
      expect(asked).toEqual([want]);
    }
  });

  it('also exits non-zero when a task finds the lease gone before the heartbeat does', async () => {
    const w = await world();
    let stopped = 0;
    // Every renewal says "renewed" but renews nothing, so the lease runs out and a rival takes it. Only a task can notice.
    const openStore = (dbPath: string) => {
      const real = new SqliteStore(dbPath);
      const wrapped = Object.create(real) as SqliteStore;
      Object.assign(wrapped, {
        transaction: real.transaction.bind(real),
        close: real.close.bind(real),
        abort: real.abort?.bind(real),
        schemaVersion: real.schemaVersion.bind(real),
        acquireLease: real.acquireLease.bind(real),
        releaseLease: real.releaseLease.bind(real),
        renewLease: () => Promise.resolve(true),
      });
      return wrapped;
    };
    const s = serve(w, [createTelegramChannel(), fakeWorker(undefined, () => void stopped++), fakeGithub(), pipeline], { openStore, lease: { ttlMs: 600, heartbeatMs: 100 } });
    await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');
    await new Promise((r) => setTimeout(r, 700));
    const rival = new SqliteStore(w.dbPath);
    try {
      await rival.acquireLease('rival', 60_000);
      expect(await s.done).toBe(1);
    } finally {
      await rival.close();
    }
    expect(stopped).toBe(1);
    expect(s.err.filter((l) => /lost the executor lease/.test(l))).toHaveLength(1);
  });

  it('exits non-zero when the kernel gave up on its store, once, and hands the lease back', async () => {
    const w = await world();
    let stopped = 0;
    let fail = false;
    const openStore = (dbPath: string) => {
      const real = new SqliteStore(dbPath);
      const wrapped = Object.create(real) as SqliteStore;
      Object.assign(wrapped, {
        transaction: <T,>(fn: (tx: StoreTx) => Promise<T>) => (fail ? Promise.reject(new StoreFatalError('ROLLBACK failed (simulated), so a transaction may be left open')) : real.transaction(fn)),
        close: real.close.bind(real),
        acquireLease: real.acquireLease.bind(real),
        renewLease: real.renewLease.bind(real),
        releaseLease: real.releaseLease.bind(real),
      });
      return wrapped as Store;
    };
    const s = serve(w, [createTelegramChannel(), fakeWorker(undefined, () => void stopped++), fakeGithub(), pipeline], { openStore });
    await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');
    fail = true;
    w.fake.say(CHAT, '/dev app Too late', OWNER);
    expect(await s.done).toBe(1);
    expect(stopped).toBe(1);
    expect(s.err.filter((l) => /^bulig: gave up on the record\. .*ROLLBACK failed/.test(l))).toHaveLength(1);
    expect(s.err.filter((l) => /lost the executor lease/.test(l))).toEqual([]);
    expect(s.out.some((l) => /stopping\. Unfinished jobs/.test(l))).toBe(false);
    expect(existsSync(`${w.dbPath}.lock`)).toBe(false);
    const left = new SqliteStore(w.dbPath);
    expect((await left.acquireLease('next', 1_000)).generation).toBe(2); // refused if it still had 30 s to run
    await left.close();
  });

  it('exits with a clear message when the token is not in the environment', async () => {
    const w = await world({ token: false });
    const s = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline]);
    expect(await s.done).toBe(2);
    expect(s.err.join('\n')).toContain(`Export it as ${TOKEN_ENV}`);
    expect(existsSync(`${w.dbPath}.lock`)).toBe(false);
  });

  it('refuses to serve with no channel enabled', async () => {
    const w = await world({ enabled: ['worker-claude-code', 'github', 'pipeline-dev'] });
    const s = serve(w, [fakeWorker(), fakeGithub(), pipeline]);
    expect(await s.done).toBe(2);
    expect(s.err.join('\n')).toMatch(/needs a channel/);
  });
});

describePg('bulig serve on Postgres, when its main connection is lost', { timeout: 60_000 }, () => {
  const server = usePgServer();
  it.skipIf(!!process.env.BULIG_PG_TEST_URL)('exits non-zero after two heartbeats when the old session cannot be ended, and does not stay up with a lease it cannot write under', async () => {
    const db = await server().newDatabase();
    const via = await relay(db.url);
    via.oneSided = true;
    let wake = () => {};
    try {
      const w = await world();
      const file = join(w.cwd, 'bulig.config.json');
      writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), store: { kind: 'postgres', urlEnv: 'TEST_SERVE_PG_URL' } }));
      const s = serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline], { env: { ...process.env, TEST_SERVE_PG_URL: via.url }, lease: { ttlMs: 4_000, heartbeatMs: 1_000 } });
      await until(() => s.out.some((l) => l.includes('serving')), 'serve to start');
      const [main] = await queryRows<{ pid: number }>(db.url, "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'bulig'");
      wake = await freeze(main!.pid);
      via.cutMain();
      w.fake.say(CHAT, '/dev app Nobody can write this', OWNER);
      expect(await Promise.race([s.done, new Promise((r) => setTimeout(() => r('still up'), 15_000))])).toBe(1);
      expect(s.err.filter((l) => /^bulig: gave up on the record\. .*could not be opened again/.test(l))).toHaveLength(1);
      expect(s.err.filter((l) => /lost the executor lease/.test(l))).toEqual([]);
      expect(await queryRows(db.url, 'SELECT expires_at > clock_timestamp() AS live FROM executor_lease')).toEqual([{ live: false }]);
      expect(await queryRows(db.url, 'SELECT id FROM jobs')).toEqual([]);
    } finally {
      wake();
      await via.close();
      await db.drop();
    }
  });

  for (const [loss, oneSided] of [['landed', false], ['not landed', false], ['landed', true], ['not landed', true]] as [Loss, boolean][]) {
    it(`the answer to a COMMIT is lost: exits non-zero, and the next serve starts at once and finishes the job (${loss}${oneSided ? ', and the server does not hear of the loss' : ''})`, async () => {
      const db = await server().newDatabase();
      const via = await relay(db.url);
      via.oneSided = oneSided;
      try {
        const w = await world();
        const file = join(w.cwd, 'bulig.config.json');
        writeFileSync(file, JSON.stringify({ ...(JSON.parse(readFileSync(file, 'utf8')) as object), store: { kind: 'postgres', urlEnv: 'TEST_SERVE_PG_URL' } }));
        const on = (url: string) => serve(w, [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline], { env: { ...process.env, TEST_SERVE_PG_URL: url } });
        const first = on(via.url);
        await until(() => first.out.some((l) => l.includes('serving')), 'the first serve');
        via.loseCommit(loss, 'stage.completed', '"build"');
        w.fake.say(CHAT, '/dev app Survive a lost answer', OWNER);
        await tapApprove(w.fake, 'plan');
        // Nobody stops it: it ends by itself, with the lease left at its usual 30 s.
        expect(await first.done).toBe(1);
        expect(via.lost).toBe(true);
        expect(first.err.filter((l) => /^bulig: gave up on the record\. .*COMMIT failed/.test(l))).toHaveLength(1);
        expect(await queryRows(db.url, 'SELECT expires_at > clock_timestamp() AS live FROM executor_lease')).toEqual([{ live: false }]);

        const second = on(db.url);
        await until(() => second.out.some((l) => l.includes('serving')), 'the second serve');
        expect(second.err).toEqual([]); // it would have said so if it had waited for the lease
        await tapApprove(w.fake, 'merge');
        await until(() => w.fake.texts(CHAT).some((t) => t.endsWith('job done')), 'job done line', 20_000);
        second.stop();
        expect(await second.done).toBe(0);
        expect(await queryRows(db.url, 'SELECT status FROM jobs')).toEqual([{ status: 'done' }]);
        expect(await queryRows(db.url, "SELECT name FROM stages WHERE status = 'running'")).toEqual([]);
        expect(await queryRows(db.url, "SELECT status FROM stages WHERE name = 'build' ORDER BY attempt")).toEqual([{ status: 'failed' }, { status: 'passed' }]);
        expect(await queryRows(db.url, "SELECT type FROM events WHERE type = 'pr.merged'")).toHaveLength(1);
      } finally {
        await via.close();
        await db.drop();
      }
    });
  }
});

/** `serve` with its own plugin list (no io.servePlugins): the real worker runs the fake claude, the real github makes a worktree in a real tmp repo. */
describe('bulig serve with its default plugin list', () => {
  const FAKE_CLAUDE = fileURLToPath(new URL('../../../plugins/worker-claude-code/test/fixtures/fake-claude.mjs', import.meta.url));
  const combos: Array<[string, string[]]> = [
    ['neither gate', []],
    ['gate-evidence only', ['gate-evidence']],
    ['gate-promise only', ['gate-promise']],
    ['both gates', ['gate-evidence', 'gate-promise']],
  ];

  it.each(combos)('the first stage reaches the pipeline and the plan approval is requested: %s', async (_name, gates) => {
    const w = await world({ enabled: ['channel-telegram', 'worker-claude-code', 'github', 'pipeline-dev', ...gates] });
    const git = (...a: string[]) => execFileSync('git', a, { cwd: w.repo, stdio: 'ignore' });
    git('init', '-b', 'main');
    writeFileSync(join(w.repo, 'a.txt'), 'x\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-m', 'init');
    const cfgPath = join(w.cwd, 'bulig.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.grants['worker-claude-code'] = ['claude.run', 'fs.worktree'];
    cfg.grants.github = ['git.push', 'gh.pr'];
    cfg.pluginConfig['worker-claude-code'] = { claudeBin: FAKE_CLAUDE };
    cfg.pluginConfig['gate-evidence'] = { mode: 'warn' };
    cfg.pluginConfig['gate-promise'] = { mode: 'warn' };
    writeFileSync(cfgPath, JSON.stringify(cfg));

    // The built-in plugins are module singletons that keep state after a stop, so each case gets fresh modules.
    vi.resetModules();
    const { runCli: freshRunCli } = await import('../src/index.ts');
    const out: string[] = [];
    const err: string[] = [];
    let stop: () => void = () => {};
    const done = freshRunCli(['serve'], { out: (l) => out.push(l), err: (l) => err.push(l), cwd: w.cwd, home: w.home, onStop: (fn) => ((stop = fn), () => {}) });
    await until(() => out.some((l) => l.includes('serving')), 'serve to start');
    w.fake.say(CHAT, '/dev app First stage', OWNER);
    await until(() => approvalMessage(w.fake, 'plan') !== undefined, 'plan approval card', 20000);
    stop();
    expect(await done).toBe(0);
    expect(err).toEqual([]);
    const store = new SqliteStore(w.dbPath);
    const plan = (await store.listStages((await store.listJobs())[0]!.id)).find((st) => st.name === 'plan')!;
    expect(plan.status).toBe('passed');
    await store.close();
  }, 30000);

  it('refuses to start when an enabled plugin is not registered, naming it', async () => {
    const w = await world({ enabled: ['channel-telegram', 'worker-claude-code', 'github', 'pipeline-dev', 'gate-promise'] });
    const err: string[] = [];
    // Serving with a plugin list that lacks gate-promise, which the config enables: the old behaviour was to skip it silently.
    expect(await runCli(['serve'], { out() {}, err: (l) => err.push(l), cwd: w.cwd, home: w.home, onStop: () => () => {}, servePlugins: [createTelegramChannel(), fakeWorker(), fakeGithub(), pipeline] })).toBe(2);
    expect(err.join('\n')).toMatch(/not registered.*gate-promise/);
    expect(existsSync(`${w.dbPath}.lock`)).toBe(false);
  });

  it('refuses a pipeline that reads a gate event when that gate is not enabled', async () => {
    const w = await world();
    const cfgPath = join(w.cwd, 'bulig.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.pluginConfig['pipeline-dev'] = { stageResultEvent: 'stage.screened' };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    const err: string[] = [];
    expect(await runCli(['serve'], { out() {}, err: (l) => err.push(l), cwd: w.cwd, home: w.home, onStop: () => () => {} })).toBe(2);
    expect(err.join('\n')).toMatch(/stage\.screened.*gate-promise is not enabled/);
  });
});

/** A local site that answers every GET with `status`, and counts the requests. */
async function site(status: number): Promise<{ url: string; hits: () => number }> {
  let hits = 0;
  const srv = createServer((_req, res) => {
    hits++;
    res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
    res.end('not ok');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  servers.push(srv);
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/health`, hits: () => hits };
}

describe('bulig serve with the monitor (ADR 0016 step 5)', () => {
  /** The world's config with the real worker and github granted, and the monitor enabled with one HTTP check on `url`. */
  async function monitorWorld(url: string, grantNet = true) {
    const w = await world({ enabled: ['channel-telegram', 'worker-claude-code', 'github', 'pipeline-dev', 'monitor'] });
    const cfgPath = join(w.cwd, 'bulig.config.json');
    const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
    cfg.grants['worker-claude-code'] = ['claude.run', 'fs.worktree'];
    cfg.grants.github = ['git.push', 'gh.pr'];
    if (grantNet) cfg.grants.monitor = ['net.http'];
    cfg.pluginConfig.monitor = { checks: [{ name: 'site', url, expectStatus: 200, everyMin: 60 }] };
    writeFileSync(cfgPath, JSON.stringify(cfg));
    return w;
  }

  it('serve loads the monitor from its own list, and Telegram posts the change', async () => {
    const s503 = await site(503);
    const w = await monitorWorld(s503.url);
    // The built-in plugins are module singletons that keep state after a stop, so this case gets fresh modules.
    vi.resetModules();
    const { runCli: freshRunCli } = await import('../src/index.ts');
    const out: string[] = [];
    const err: string[] = [];
    let stop: () => void = () => {};
    const done = freshRunCli(['serve'], { out: (l) => out.push(l), err: (l) => err.push(l), cwd: w.cwd, home: w.home, onStop: (fn) => ((stop = fn), () => {}) });
    await until(() => w.fake.texts(CHAT).some((t) => t.startsWith('monitor:')), 'the monitor post', 10000);
    expect(w.fake.texts(CHAT).filter((t) => t.startsWith('monitor:'))).toEqual(['monitor: site ALERT (first check): answered 503, expected 200']);
    expect(s503.hits()).toBe(1);
    stop();
    expect(await done).toBe(0);
    expect(err).toEqual([]);
    const store = new SqliteStore(w.dbPath);
    const events = (await store.eventsAfter(0)).filter((e) => e.type === 'monitor.changed');
    expect(events.map((e) => [e.source, e.payload])).toEqual([['monitor', { name: 'site', from: 'new', to: 'alert', detail: 'answered 503, expected 200' }]]);
    await store.close();
  }, 20000);

  it('refuses to start a monitor with an HTTP check and no net.http grant, naming the capability', async () => {
    const s503 = await site(503);
    const w = await monitorWorld(s503.url, false);
    vi.resetModules();
    const { runCli: freshRunCli } = await import('../src/index.ts');
    const err: string[] = [];
    expect(await freshRunCli(['serve'], { out() {}, err: (l) => err.push(l), cwd: w.cwd, home: w.home, onStop: () => () => {} })).toBe(2);
    expect(err.join('\n')).toMatch(/"monitor" was denied "net\.http"/);
    expect(s503.hits()).toBe(0);
    expect(existsSync(`${w.dbPath}.lock`)).toBe(false);
  });
});

describe('the shipped example config', () => {
  it('loads, enables the Telegram channel, and grants it what it needs', () => {
    const root = mkdtempSync(join(tmpdir(), 'bulig-example-'));
    dirs.push(root);
    const home = join(root, 'home');
    mkdirSync(home);
    writeFileSync(join(root, 'bulig.config.json'), readFileSync(new URL('../../../bulig.config.example.json', import.meta.url)));
    const { config } = loadConfig(root, home);
    expect(config.enabled).toContain('channel-telegram');
    expect(config.enabled).toContain('gate-evidence');
    expect(config.pluginConfig['gate-evidence']).toEqual({ mode: 'warn', enabled: true });
    expect(config.grants['gate-evidence']).toBeUndefined(); // it needs no capability
    expect(config.grants['channel-telegram']).toEqual(['channel.send:telegram', 'approval.grant']);
    // Only the channels and the pipeline hold the approval and merge capabilities.
    const holders = Object.entries(config.grants).filter(([, caps]) => caps.some((c) => c === 'approval.grant' || c === 'merge.request'));
    expect(holders.map(([name]) => name).sort()).toEqual(['channel-cli', 'channel-telegram', 'pipeline-dev']);
    expect(config.grants['pipeline-dev']).toEqual(['merge.request', 'jobs.write', 'revert.request']);
    // The Eyes (ADR 0015): live-check on with its one grant, and an eyes entry whose alias and path match the Telegram repos.
    expect(config.enabled).toContain('live-check');
    expect(config.grants['live-check']).toEqual(['net.http']);
    expect(() => assertEyesWiring(config, home)).not.toThrow();
    expect(config.pluginConfig['channel-telegram']).toMatchObject({ tokenEnv: 'BULIG_TELEGRAM_TOKEN', allowedChatIds: [123456789] });
    // Memory (ADR 0016) ships off: its grants and config are there, but it is not enabled and pipeline-dev does not ask it for notes.
    expect(config.enabled).not.toContain('memory');
    expect(config.grants.memory).toEqual(['memory.write', 'fs.export']);
    expect(config.pluginConfig.memory).toMatchObject({ exportDir: '~/.bulig/memory' });
    expect(config.pluginConfig['pipeline-dev']).toMatchObject({ recall: 'shadow' });
    // The monitor (ADR 0016) ships off too: its grant and checks are there, they parse, and the only host is example.com.
    expect(config.enabled).not.toContain('monitor');
    expect(config.grants.monitor).toEqual(['net.http']);
    const checks = parseMonitorConfig(config.pluginConfig.monitor);
    expect(checks.map((c) => c.type)).toEqual(['http', 'idle', 'error']);
    for (const c of checks) if (c.type === 'http') expect(new URL(c.url).hostname).toBe('example.com');
  });
});
