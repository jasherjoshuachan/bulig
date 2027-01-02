import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { LeaseLostError, OtherWriterError, PostgresStore, StoreBrokenError, StoreFatalError, type KernelOptions, type PostgresStoreOptions } from '../src/index.ts';
import { kernelWith, probe } from './helpers.ts';
import { relay, type Loss } from './pg-relay.ts';
import { describePg, freeze, pgSupport, queryRows, usePgServer, type PgDatabase } from './pg-throwaway.ts';

// The store's main connection dies and the server lives (ADR 0027). Every connection here is a real one to a real server. Where a test
// needs the connection to die at one exact moment, a small relay stands between the two and hangs up then (pg-relay.ts).

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const until = async (what: string, ok: () => boolean | Promise<boolean>) => {
  const end = Date.now() + 5_000;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`waited 5 s for ${what}`);
    await sleep(20);
  }
};
const settled = (p: Promise<unknown>) => p.then((v) => ({ ok: v }), (e: unknown) => ({ err: e as Error }));

/** The main connection's sessions, as the server sees them. The lease has another name ('bulig-lease'). */
const MAIN = "FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'bulig'";
const mainSessions = async (url: string) => (await queryRows<{ pid: number }>(url, `SELECT pid ${MAIN}`)).map((r) => r.pid);
/** End the store's main session on the server and wait until it is gone. */
const killMain = async (url: string) => {
  // The session of a writer that was just refused can still be listed for a moment after its open() rejected, on a busy machine.
  await until('the main session to be the only one', async () => (await mainSessions(url)).length === 1);
  expect(await queryRows(url, `SELECT pg_terminate_backend(pid) AS ok ${MAIN}`)).toEqual([{ ok: true }]);
  await until('the killed session to go', async () => (await mainSessions(url)).length === 0);
};
const titles = async (url: string) => (await queryRows<{ title: string }>(url, 'SELECT title FROM jobs ORDER BY ord')).map((r) => r.title);

describePg('PostgresStore when its main connection is lost', () => {
  const server = usePgServer();
  const undo: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const u of undo.splice(0).reverse()) await u();
  });
  const freshDb = async (): Promise<PgDatabase> => {
    const db = await server().newDatabase();
    undo.push(() => db.drop());
    return db;
  };
  const open = async (url: string, options?: PostgresStoreOptions) => {
    const s = await PostgresStore.open(url, options);
    undo.push(() => s.close().catch(() => {}));
    return s;
  };
  const relayTo = async (url: string) => {
    const r = await relay(url);
    undo.push(() => r.close());
    return r;
  };

  describe('the store', () => {
    it('killed while idle: the next call works on a new connection, which has the writer lock again', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await s.createJob({ repo: 'r', title: 'before' });
      const [was] = await mainSessions(db.url);
      await killMain(db.url);

      await s.transaction((tx) => tx.createJob({ repo: 'r', title: 'after' }));
      expect(await titles(db.url)).toEqual(['before', 'after']);
      const now = await mainSessions(db.url);
      expect(now).toHaveLength(1);
      expect(now[0]).not.toBe(was);
      await expect(PostgresStore.open(db.url)).rejects.toBeInstanceOf(OtherWriterError);
      // And once more: it is not a single spare.
      await killMain(db.url);
      expect(await s.listJobs()).toHaveLength(2);
    });

    it('calls made at the same moment after the loss share one new connection', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await killMain(db.url);
      expect(await Promise.all([s.listJobs(), s.getState('p', 'k'), s.schemaVersion()])).toEqual([[], undefined, expect.any(Number)]);
      expect(await mainSessions(db.url)).toHaveLength(1);
    });

    it('a reader comes back too', async () => {
      const db = await freshDb();
      await (await open(db.url)).close();
      const reader = await open(db.url, { mode: 'reader' });
      await killMain(db.url);
      expect(await reader.listJobs()).toEqual([]);
    });

    it('killed in the middle of a transaction, between two statements: it fails, and nothing of it is kept, also not what it writes after the loss', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      const err = await settled(
        s.transaction(async (tx) => {
          await tx.createJob({ repo: 'r', title: 'before the loss' });
          await killMain(db.url);
          await tx.createJob({ repo: 'r', title: 'after the loss' });
        }),
      );
      expect(err).toHaveProperty('err');
      // Not fatal: no COMMIT was sent, so the caller may ask again.
      expect((err as { err: Error }).err).not.toBeInstanceOf(StoreFatalError);
      expect(await titles(db.url)).toEqual([]);
      await s.transaction((tx) => tx.createJob({ repo: 'r', title: 'asked again' }));
      expect(await titles(db.url)).toEqual(['asked again']);
    });

    it('a function that carries on after the loss is not reported as committed, and its later writes do not land on a new connection', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await expect(
        s.transaction(async (tx) => {
          await tx.createJob({ repo: 'r', title: 'before the loss' });
          await killMain(db.url);
          await tx.createJob({ repo: 'r', title: 'after the loss' }).catch(() => {}); // swallowed
          await tx.setState('p', 'k', 1).catch(() => {});
          return 'finished';
        }),
      ).rejects.toThrow(/lost before the commit, so nothing was committed/);
      expect(await titles(db.url)).toEqual([]);
      expect(await s.getState('p', 'k')).toBeUndefined();
    });

    it('killed while a statement of a transaction is running: it fails without being fatal, and the function is not run a second time', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      const locker = new pg.Client({ connectionString: db.url });
      await locker.connect();
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE plugin_state IN ACCESS EXCLUSIVE MODE');
      let runs = 0;
      const result = settled(
        s.transaction(async (tx) => {
          runs++;
          await tx.createJob({ repo: 'r', title: 'doomed' });
          await tx.setState('p', 'k', 1); // waits for the lock
        }),
      );
      await until('the write to wait for the lock', async () => (await queryRows(db.url, `SELECT 1 ${MAIN} AND wait_event_type = 'Lock'`)).length === 1);
      await killMain(db.url);
      const { err } = (await result) as { err: Error };
      await locker.end();
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(StoreFatalError);
      expect(runs).toBe(1);
      expect(await s.listJobs()).toEqual([]);
      expect(await s.getState('p', 'k')).toBeUndefined();
    });

    it.each(['57P01', '25P03', '25P04'])('the server ends the session in answer to the ROLLBACK (%s): not fatal, the caller hears its own error', async (code) => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const s = await open(via.url);
      via.goodbyeAtRollback = code;
      const failing = s.transaction(async (tx) => {
        await tx.createJob({ repo: 'r', title: 'doomed' });
        throw new Error('the function fails');
      });
      await expect(failing).rejects.toThrow(/^the function fails$/);
      expect(await s.listJobs()).toEqual([]);
    });

    for (const [loss, kept] of [['landed', ['unsure']], ['not landed', []]] as [Loss, string[]][]) {
      it(`the connection dies at COMMIT (${loss}): fatal either way, because the store cannot tell the two apart`, async () => {
        const db = await freshDb();
        const via = await relayTo(db.url);
        const s = await open(via.url);
        via.loseCommit(loss);
        const { err } = (await settled(s.transaction((tx) => tx.createJob({ repo: 'r', title: 'unsure' })))) as { err: Error };
        expect(err).toBeInstanceOf(StoreFatalError);
        expect(err.message).toMatch(/COMMIT failed .* what the record holds is unknown/);
        await until('the session to go', async () => (await mainSessions(db.url)).length === 0);
        expect(await titles(db.url)).toEqual(kept);
      });
    }

    for (const [loss, oneSided] of [['landed', false], ['not landed', false], ['landed', true], ['not landed', true]] as [Loss, boolean][]) {
      it(`the connection dies at the COMMIT of a transaction that only read (${loss}${oneSided ? ', and the server does not hear of it' : ''}): not fatal, and the next call works`, async () => {
        const db = await freshDb();
        const via = await relayTo(db.url);
        via.oneSided = oneSided;
        const s = await open(via.url);
        await s.acquireLease('k', 60_000);
        await s.createJob({ repo: 'r', title: 'before' });
        via.loseCommit(loss);
        const got = await settled(s.transaction(async (tx) => (await tx.assertLease('k', 1), tx.listJobs())));
        expect(via.lost).toBe(true);
        expect((got as { err: Error }).err).not.toBeInstanceOf(StoreFatalError);
        expect((got as { err: Error }).err.message).toMatch(/only read/);
        // The mark is per transaction: a write after it is in doubt again when its COMMIT is lost.
        await s.transaction((tx) => tx.createJob({ repo: 'r', title: 'after' }));
        expect(await titles(db.url)).toEqual(['before', 'after']);
        via.loseCommit(loss);
        const write = await settled(s.transaction(async (tx) => (await tx.createJob({ repo: 'r', title: 'in doubt' }), tx.listJobs())));
        expect((write as { err: Error }).err).toBeInstanceOf(StoreFatalError);
      });
    }

    it('the lease still fences writes on the new connection', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      const rival = await open(db.url, { mode: 'reader' });
      const { generation } = await s.acquireLease('a', 60_000);
      await queryRows(db.url, `SELECT pg_terminate_backend(pid) ${MAIN} AND pid IN (SELECT pid FROM pg_locks WHERE locktype = 'advisory')`);
      const write = (title: string) =>
        s.transaction(async (tx) => {
          await tx.assertLease('a', generation);
          await tx.createJob({ repo: 'r', title });
        });
      await until('the store to come back', async () => 'ok' in (await settled(write('still ours'))));
      // The lease was never lost: it has a connection of its own.
      expect(await s.renewLease('a', generation, 60_000)).toBe(true);
      await queryRows(db.url, "UPDATE executor_lease SET expires_at = now() - interval '1 second'");
      await rival.acquireLease('b', 60_000);
      await expect(write('too late')).rejects.toBeInstanceOf(LeaseLostError);
      expect(await titles(db.url)).toEqual(['still ours']);
    });

    it('gives up for good only when opening again keeps failing: a new connection starts the count over, and a first one is not counted', async () => {
      const db = await freshDb();
      const s = await open(db.url, { awayMs: 300 });
      for (const round of ['one', 'two']) {
        await killMain(db.url);
        const other = await open(db.url);
        await expect(s.listJobs()).rejects.toBeInstanceOf(OtherWriterError);
        if (round === 'two') {
          await sleep(350);
          await expect(s.listJobs()).rejects.toBeInstanceOf(StoreFatalError);
          await expect(open(db.url, { awayMs: 0 })).rejects.toBeInstanceOf(OtherWriterError);
        }
        await other.close();
        if (round === 'one') await s.listJobs();
        await sleep(350);
      }
    });

    it('while another writer has the lock the store stays out, and comes back when it is free', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await killMain(db.url);
      const other = await open(db.url);
      await expect(s.createJob({ repo: 'r', title: 'no' })).rejects.toBeInstanceOf(OtherWriterError);
      await other.close();
      await s.createJob({ repo: 'r', title: 'yes' });
      expect(await titles(db.url)).toEqual(['yes']);
    });

    it.skipIf(!!process.env.BULIG_PG_TEST_URL || !pgSupport.available)('the server restarts: calls fail while it is down and work when it is back', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await s.createJob({ repo: 'r', title: 'before' });
      const power = server().power!;
      power.off();
      try {
        await expect(s.listJobs()).rejects.toThrow();
        await expect(s.listJobs()).rejects.toThrow();
      } finally {
        power.on();
      }
      await s.transaction((tx) => tx.createJob({ repo: 'r', title: 'after' }));
      expect(await titles(db.url)).toEqual(['before', 'after']);
      await expect(PostgresStore.open(db.url)).rejects.toBeInstanceOf(OtherWriterError);
    });

    it('close() during a reconnect: the store stays closed and leaves no connection and no writer lock behind', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const s = await open(via.url);
      via.hold = true;
      await killMain(db.url);
      const call = settled(s.listJobs());
      await until('the reconnect to start', () => via.held.length === 1);
      via.goodbyeMs = 300; // the server hears the goodbye late, so a close() that did not wait for it would return with the lock still held
      const closing = s.close();
      via.letGo();
      await closing;
      expect(await mainSessions(db.url)).toEqual([]);
      expect((await call) as { err: Error }).toMatchObject({ err: { message: expect.stringMatching(/closed/) } });
      await open(db.url); // refused if the lock were still held
      expect(await mainSessions(db.url)).toHaveLength(1);
      await expect(s.listJobs()).rejects.toThrow(/closed/);
      expect(via.held).toHaveLength(0);
    });

    for (const path of ['abort', 'reconnect'] as const) {
      it(`a pid the server has given to another session: ${path === 'abort' ? 'abort()' : 'a reconnect'} does not end that session`, async () => {
        const db = await freshDb();
        const s = await open(db.url);
        await s.acquireLease('a', 60_000);
        const other = new pg.Client({ connectionString: db.url, application_name: 'other' });
        other.on('error', () => {});
        await other.connect();
        undo.push(() => other.end().catch(() => {}));
        const { pid } = (await other.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!;
        // As if the store's session was over and its pid used again: the store remembers this pid, with the start of its own session.
        const inside = s as unknown as { connected(): Promise<pg.Client & { processID: number }>; sessions?: WeakMap<pg.Client, { pid: number }> };
        const client = await inside.connected();
        client.processID = pid;
        if (inside.sessions) inside.sessions.get(client)!.pid = pid;
        if (path === 'abort') s.abort();
        else {
          await killMain(db.url);
          expect(await s.listJobs()).toEqual([]);
        }
        await s.close();
        expect((await other.query('SELECT 1 AS here')).rows).toEqual([{ here: 1 }]);
      });
    }

    it.skipIf(!!process.env.BULIG_PG_TEST_URL)('a session that takes a moment to end: close() after abort() waits for it, so the next writer gets in', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await s.acquireLease('a', 60_000);
      const wake = await freeze((await mainSessions(db.url))[0]!);
      undo.push(async () => wake());
      s.abort();
      setTimeout(wake, 300);
      await s.close();
      expect(await mainSessions(db.url)).toEqual([]);
      await open(db.url);
    });

    it.skipIf(!!process.env.BULIG_PG_TEST_URL)('the server never answers the request to end a session: abort() and close() still come to an end', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await s.acquireLease('a', 60_000);
      const [lease] = await queryRows<{ pid: number }>(db.url, "SELECT pid FROM pg_stat_activity WHERE datname = current_database() AND application_name = 'bulig-lease'");
      const wake = await freeze(lease!.pid);
      undo.push(async () => wake());
      s.abort();
      const from = Date.now();
      await s.close();
      expect(Date.now() - from).toBeLessThan(6_000);
    }, 20_000);

    it('abort() while a reconnect waits on the server: that session is ended too, so it does not keep the writer lock', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      await s.acquireLease('a', 60_000);
      const locker = new pg.Client({ connectionString: db.url });
      await locker.connect();
      undo.push(() => locker.end());
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE bulig_schema IN ACCESS EXCLUSIVE MODE');
      await killMain(db.url);
      const call = settled(s.listJobs());
      await until('the schema check to wait', async () => (await queryRows(db.url, `SELECT 1 ${MAIN} AND wait_event_type = 'Lock'`)).length === 1);
      s.abort();
      expect(await call).toHaveProperty('err');
      await until('the session to be ended, with the lock still held', async () => (await mainSessions(db.url)).length === 0);
      await s.close();
    });

    it('abort() during a reconnect: the reconnect is cut off at once and never tried again', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const s = await open(via.url);
      via.hold = true;
      await killMain(db.url);
      const call = settled(s.listJobs());
      await until('the reconnect to start', () => via.held.length === 1);
      const t0 = Date.now();
      s.abort();
      expect(await call).toHaveProperty('err');
      expect(Date.now() - t0).toBeLessThan(2_000); // not the 10 s a connect may take
      await expect(s.listJobs()).rejects.toThrow(/aborted/);
      expect(via.held).toHaveLength(1);
      expect(await mainSessions(db.url)).toEqual([]);
    });
  });

  describe('a running kernel', () => {
    /** A kernel on Postgres whose lease is renewed five times a second, with one plugin. */
    const kernel = async (url: string, extra: Partial<KernelOptions> = {}, storeOptions: PostgresStoreOptions = {}) => {
      const { plugin, box } = probe({ needs: ['jobs.read', 'jobs.write'] });
      const lost: string[] = [];
      const broken: string[] = [];
      const k = kernelWith({
        plugins: [plugin],
        grants: { demo: ['jobs.read', 'jobs.write'] },
        store: await open(url, storeOptions),
        leaseTtlMs: 5_000,
        leaseHeartbeatMs: 200,
        onLeaseLost: (reason) => void lost.push(reason),
        onStoreBroken: (reason) => void broken.push(reason),
        ...extra,
      });
      undo.push(() => k.stop().catch(() => {}));
      return { k, ctx: () => box.ctx!, lost, broken };
    };
    const running = async (url: string, extra: Partial<KernelOptions> = {}, storeOptions: PostgresStoreOptions = {}) => {
      const made = await kernel(url, extra, storeOptions);
      await made.k.start();
      return { ...made, ctx: made.ctx() };
    };
    /** A lease no test waits out: a kernel that starts well inside it was handed the lease. */
    const LONG = { leaseTtlMs: 60_000, leaseHeartbeatMs: 10_000, leaseWaitMs: 5_000 };
    const nextStarts = async (url: string) => {
      const next = await running(url, LONG);
      expect(next.ctx.generation).toBe(2);
      return next;
    };

    it('loses only its main connection: plugin calls go on, under the same lease', async () => {
      const db = await freshDb();
      const { k, ctx, lost } = await running(db.url);
      const job = await ctx.jobs.create({ repo: '/r', title: 'one' });
      const lease = () => queryRows(db.url, 'SELECT holder, generation, expires_at > clock_timestamp() AS live FROM executor_lease');
      const before = await lease();
      await killMain(db.url);
      await ctx.jobs.setStatus(job.id, 'running');
      expect((await k.jobs.get(job.id))!.status).toBe('running');
      expect((await k.history(job.id)).map((e) => e.type)).toEqual(['job.created', 'job.status']);
      await sleep(600); // a few heartbeats
      expect(lost).toEqual([]);
      expect(await lease()).toEqual(before);
    });

    it('loses it inside a task: the kernel does not give up on the store, and the plugin call is made again and lands once', async () => {
      const db = await freshDb();
      const { ctx, lost } = await running(db.url);
      const locker = new pg.Client({ connectionString: db.url });
      await locker.connect();
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE jobs IN ACCESS EXCLUSIVE MODE');
      const creating = ctx.jobs.create({ repo: '/r', title: 'one' });
      creating.catch(() => {});
      await until('the write to wait for the lock', async () => (await queryRows(db.url, `SELECT 1 ${MAIN} AND wait_event_type = 'Lock'`)).length === 1);
      expect(await queryRows(db.url, `SELECT pg_terminate_backend(pid) AS ok ${MAIN}`)).toEqual([{ ok: true }]);
      await locker.query('COMMIT');
      await locker.end();
      expect((await creating).title).toBe('one');
      expect(await titles(db.url)).toEqual(['one']);
      expect(await queryRows(db.url, "SELECT type FROM events WHERE type = 'job.created'")).toHaveLength(1);
      expect(lost).toEqual([]);
    });

    it('loses the COMMIT of a call that only reads: the call is made again, and the kernel does not give up on the store', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const { ctx, broken, lost } = await running(via.url);
      const job = await ctx.jobs.create({ repo: '/r', title: 'one' });
      via.loseCommit('landed');
      expect((await ctx.jobs.list()).map((j) => j.id)).toEqual([job.id]);
      expect(via.lost).toBe(true);
      await ctx.jobs.setStatus(job.id, 'running');
      expect([broken, lost]).toEqual([[], []]);
    });

    it('loses the answer to a COMMIT: the call is not made again, and the caller hears that it may have been kept', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const { k, ctx } = await running(via.url);
      via.loseCommit('landed');
      const { err } = (await settled(ctx.jobs.create({ repo: '/r', title: 'one' }))) as { err: Error };
      expect(err).toBeInstanceOf(StoreBrokenError);
      expect(err.message).toMatch(/may or may not have been kept/);
      await sleep(500); // longer than the first waits between tries
      expect(await titles(db.url)).toEqual(['one']); // it had been kept, once
      await expect(k.jobs.list()).rejects.toBeInstanceOf(StoreBrokenError);
      expect(await mainSessions(db.url)).toEqual([]);
    });

    for (const loss of ['landed', 'not landed'] as Loss[]) {
      it(`gives up on its store at a lost COMMIT (${loss}): the owner is told once, stop() hands the lease back, and the next kernel starts at once`, async () => {
        const db = await freshDb();
        const via = await relayTo(db.url);
        const { k, ctx, lost, broken } = await running(via.url, LONG);
        via.loseCommit(loss, 'INSERT INTO jobs');
        const made = Promise.allSettled([ctx.jobs.create({ repo: '/r', title: 'one' }), ctx.jobs.list(), ctx.state.set('a', 1)]);
        await until('the owner to be told', () => broken.length > 0);
        expect((await made).map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
        await k.stop();
        expect(broken).toHaveLength(1);
        expect(broken[0]).toMatch(/COMMIT failed .* may or may not have been kept/);
        await until('its sessions to go', async () => (await queryRows(db.url, "SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND application_name LIKE 'bulig%'")).length === 0);
        expect(lost).toEqual([]);
        const next = await nextStarts(db.url);
        expect((await next.ctx.jobs.list()).map((j) => j.title)).toEqual(loss === 'landed' ? ['one'] : []);
        expect(await titles(db.url)).toEqual(loss === 'landed' ? ['one'] : []);
      });
    }

    it('gives up on a statement that never comes back: its session is ended on the server, so the next kernel is not kept out by it', async () => {
      const db = await freshDb();
      const { k, ctx, lost, broken } = await running(db.url, { ...LONG, storeTimeoutMs: 1_000, storeBrokenMs: 1_500, storeRetryMs: 0 });
      const [stuck] = await mainSessions(db.url);
      const locker = new pg.Client({ connectionString: db.url });
      await locker.connect();
      undo.push(() => locker.end());
      await locker.query('BEGIN');
      await locker.query('LOCK TABLE plugin_state IN ACCESS EXCLUSIVE MODE');
      const write = settled(ctx.state.set('a', 1));
      await until('the owner to be told', () => broken.length > 0);
      expect(broken[0]).toMatch(/did not come back within 1500 ms/);
      expect(await write).toHaveProperty('err');
      await k.stop();
      expect(broken).toHaveLength(1);
      expect(lost).toEqual([]);
      // The lock that held the statement up is still there.
      const next = await nextStarts(db.url);
      expect(await mainSessions(db.url)).not.toContain(stuck);
      await locker.query('COMMIT');
      expect(await next.ctx.state.get('a')).toBeUndefined();
    });

    it('a release that gets no answer does not hold stop() up: it is given up on, and the lease runs out instead', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const { k, ctx, broken } = await running(via.url, LONG);
      via.loseCommit('not landed', 'INSERT INTO jobs');
      ctx.jobs.create({ repo: '/r', title: 'one' }).catch(() => {});
      await until('the owner to be told', () => broken.length > 0);
      const locker = new pg.Client({ connectionString: db.url });
      await locker.connect();
      undo.push(() => locker.end());
      await locker.query('BEGIN');
      await locker.query('SELECT 1 FROM executor_lease FOR UPDATE');
      const t0 = Date.now();
      await k.stop();
      expect(Date.now() - t0).toBeGreaterThan(4_000); // it did try
      expect(Date.now() - t0).toBeLessThan(9_000);
      expect(await queryRows(db.url, 'SELECT expires_at > clock_timestamp() AS live FROM executor_lease')).toEqual([{ live: true }]);
    }, 20_000);

    // Only the client's side is cut: it hears that the connection is gone, and the server keeps the session, with its writer lock.
    describe('when the server does not hear of the loss', () => {
      const cutOff = async (url: string) => {
        const via = await relayTo(url);
        via.oneSided = true;
        return via;
      };
      /** The table lock that keeps a write waiting on the server. */
      const holding = async (url: string, table: string) => {
        const c = new pg.Client({ connectionString: url });
        c.on('error', () => {});
        await c.connect();
        undo.push(() => c.end().catch(() => {}));
        await c.query('BEGIN');
        await c.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
        return c;
      };

      it('cut while idle: the old session is ended, and the next call works under the same lease', async () => {
        const db = await freshDb();
        const via = await cutOff(db.url);
        const { ctx, lost, broken } = await running(via.url);
        const [was] = await mainSessions(db.url);
        via.cutMain();
        await sleep(100);
        expect(await mainSessions(db.url)).toEqual([was]); // the server has not noticed
        expect((await ctx.jobs.create({ repo: '/r', title: 'one' })).title).toBe('one');
        expect(await titles(db.url)).toEqual(['one']);
        const now = await mainSessions(db.url);
        expect(now).toHaveLength(1);
        expect(now[0]).not.toBe(was);
        await sleep(600); // a few heartbeats
        expect([...broken, ...lost]).toEqual([]);
      });

      it('cut before the lease connection is open: the new connection ends the old session itself', async () => {
        const db = await freshDb();
        const via = await cutOff(db.url);
        const s = await open(via.url);
        via.cutMain();
        await sleep(100);
        await s.createJob({ repo: 'r', title: 'one' });
        expect(await titles(db.url)).toEqual(['one']);
        expect(await mainSessions(db.url)).toHaveLength(1);
      });

      it('cut in the middle of a task: the plugin call is made again and lands once', async () => {
        const db = await freshDb();
        const via = await cutOff(db.url);
        const { ctx, lost, broken } = await running(via.url);
        const lock = await holding(db.url, 'jobs');
        const [was] = await mainSessions(db.url);
        const creating = settled(ctx.jobs.create({ repo: '/r', title: 'one' }));
        await until('the write to wait for the lock', async () => (await queryRows(db.url, `SELECT 1 ${MAIN} AND wait_event_type = 'Lock'`)).length === 1);
        via.cutMain();
        await until('the old session to be ended', async () => !(await mainSessions(db.url)).includes(was!));
        await lock.query('COMMIT');
        expect(await creating).toMatchObject({ ok: { title: 'one' } });
        expect(await titles(db.url)).toEqual(['one']);
        expect(await queryRows(db.url, "SELECT type FROM events WHERE type = 'job.created'")).toHaveLength(1);
        expect([...broken, ...lost]).toEqual([]);
      });

      for (const loss of ['landed', 'not landed'] as Loss[]) {
        it(`cut at COMMIT (${loss}): the kernel gives up, has the old session ended, and the next one starts at once`, async () => {
          const db = await freshDb();
          const via = await cutOff(db.url);
          const { k, ctx, lost, broken } = await running(via.url, LONG);
          via.loseCommit(loss, 'INSERT INTO jobs');
          expect(await settled(ctx.jobs.create({ repo: '/r', title: 'one' }))).toHaveProperty('err');
          await k.stop();
          expect(broken).toHaveLength(1);
          expect(lost).toEqual([]);
          expect(await mainSessions(db.url)).toEqual([]);
          const next = await nextStarts(db.url);
          if (loss === 'not landed') await next.ctx.jobs.create({ repo: '/r', title: 'one' });
          expect((await next.ctx.jobs.list()).map((j) => j.title)).toEqual(['one']);
          expect(await titles(db.url)).toEqual(['one']);
        });
      }

      it('cut, and then stopped before any call: a clean stop has the old session ended too', async () => {
        const db = await freshDb();
        const via = await cutOff(db.url);
        const { k } = await running(via.url, LONG);
        via.cutMain();
        await sleep(100);
        await k.stop();
        await nextStarts(db.url);
      });

      it.skipIf(!!process.env.BULIG_PG_TEST_URL)('an old session that cannot be ended: the kernel gives up after a while, and hands the lease back', async () => {
        const db = await freshDb();
        const via = await cutOff(db.url);
        const { k, ctx, lost, broken } = await running(via.url, LONG, { awayMs: 1_000 });
        const [was] = await mainSessions(db.url);
        // A stopped process takes no signal, so the server's request to end it goes unanswered. It is a backend of this test's own cluster.
        const wake = await freeze(was!);
        undo.push(async () => wake());
        via.cutMain();
        const write = settled(ctx.jobs.create({ repo: '/r', title: 'one' }));
        await expect.poll(() => broken.length, { timeout: 15_000 }).toBe(1);
        expect(broken[0]).toMatch(/could not be opened again/);
        expect(await write).toMatchObject({ err: { name: 'StoreBrokenError' } });
        await k.stop();
        expect(broken).toHaveLength(1);
        expect(lost).toEqual([]);
        expect(await queryRows(db.url, 'SELECT expires_at > clock_timestamp() AS live FROM executor_lease')).toEqual([{ live: false }]);
        // Nothing gets in beside it while it may still be there.
        await expect(PostgresStore.open(db.url)).rejects.toBeInstanceOf(OtherWriterError);
        wake();
        await until('the old session to go', async () => (await mainSessions(db.url)).length === 0);
        await nextStarts(db.url);
        expect(await titles(db.url)).toEqual([]);
      }, 40_000);
    });

    it('another kernel got the writer lock while this one was cut off: this one gives up, and never ends the session of the other', async () => {
      const db = await freshDb();
      const { k, ctx, broken, lost } = await running(db.url, LONG, { awayMs: 500 });
      await killMain(db.url);
      const other = await open(db.url);
      const theirs = await mainSessions(db.url);
      expect(await settled(ctx.jobs.create({ repo: '/r', title: 'no' }))).toHaveProperty('err');
      await until('the owner to be told', () => broken.length > 0);
      expect(broken[0]).toMatch(/Another Bulig kernel/);
      await k.stop();
      expect(lost).toEqual([]);
      expect(await mainSessions(db.url)).toEqual(theirs);
      await other.createJob({ repo: 'r', title: 'theirs' });
      expect(await titles(db.url)).toEqual(['theirs']);
    }, 20_000);

    it('does not tell the owner about a store that breaks while the kernel stops: the process is ending anyway', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const { k, ctx, broken, lost } = await running(via.url, LONG);
      via.loseCommit('not landed', 'INSERT INTO jobs');
      const made = settled(ctx.jobs.create({ repo: '/r', title: 'one' }));
      await k.stop();
      expect(await made).toHaveProperty('err');
      expect(via.lost).toBe(true);
      expect([...broken, ...lost]).toEqual([]);
      await nextStarts(db.url);
    });

    it('a start whose own write is lost fails, tells the owner nothing more, and lets the lease go', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const { k, broken, lost } = await kernel(via.url, LONG);
      via.loseCommit('landed', 'kernel.started');
      await expect(k.start()).rejects.toThrow(/may or may not have been kept/);
      expect(via.lost).toBe(true);
      await k.stop();
      expect([...broken, ...lost]).toEqual([]);
      await nextStarts(db.url);
    });

    it.skipIf(!!process.env.BULIG_PG_TEST_URL || !pgSupport.available)('a server restart takes the lease connection too, so it still ends the kernel (ADR 0010)', async () => {
      const db = await freshDb();
      const { lost } = await running(db.url);
      const power = server().power!;
      power.off();
      power.on();
      await until('the kernel to say it lost the lease', () => lost.length === 1);
      expect(lost[0]).toMatch(/the renewal failed/);
    });
  });
});
