import { connect, createServer, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import pg from 'pg';
import { parse as parseConnectionString } from 'pg-connection-string';
import { LeaseLostError, OtherWriterError, PostgresStore, StoreBrokenError, StoreFatalError, type KernelOptions } from '../src/index.ts';
import { kernelWith, probe } from './helpers.ts';
import { describePg, pgSupport, queryRows, usePgServer, type PgDatabase } from './pg-throwaway.ts';

// The store's main connection dies and the server lives (ADR 0027). Every connection here is a real one to a real server. Where a test
// needs the connection to die at one exact moment, a small relay stands between the two and hangs up then.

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
  expect(await queryRows(url, `SELECT pg_terminate_backend(pid) AS ok ${MAIN}`)).toEqual([{ ok: true }]);
  await until('the killed session to go', async () => (await mainSessions(url)).length === 0);
};
const titles = async (url: string) => (await queryRows<{ title: string }>(url, 'SELECT title FROM jobs ORDER BY ord')).map((r) => r.title);

/** A relay in front of the server. */
async function relay(url: string) {
  const { host, port } = parseConnectionString(url);
  const sockets = new Set<Socket>();
  const held: (() => void)[] = [];
  const state = {
    url: '',
    /** Take new connections but do not pass them on, until `letGo`. */
    hold: false,
    held,
    letGo: () => held.splice(0).forEach((go) => go()),
    /** What to do with the next COMMIT, once: pass it on and hang up instead of handing back its answer, or hang up instead of passing it on. */
    nextCommit: undefined as 'lose the answer' | 'lose the commit' | undefined,
    /** Answer the next ROLLBACK the way a server does that is ending the session, and hang up a moment later. */
    goodbyeAtRollback: false,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  const server = createServer((client) => {
    sockets.add(client);
    client.on('error', () => {});
    const pass = () => {
      const upstream = host!.startsWith('/') ? connect(`${host}/.s.PGSQL.${port}`) : connect(Number(port ?? 5432), host!);
      sockets.add(upstream);
      upstream.on('error', () => {});
      let loseAnswer = false;
      client.on('data', (chunk) => {
        const lose = chunk.includes('COMMIT\0') ? state.nextCommit : undefined;
        if (lose) state.nextCommit = undefined;
        if (lose === 'lose the commit') return void (client.destroy(), upstream.destroy());
        if (state.goodbyeAtRollback && chunk.includes('ROLLBACK\0')) {
          state.goodbyeAtRollback = false;
          upstream.destroy();
          const fields = Buffer.from('SFATAL\0VFATAL\0C57P01\0Mterminating connection due to administrator command\0\0');
          const length = Buffer.alloc(4);
          length.writeInt32BE(fields.length + 4);
          client.write(Buffer.concat([Buffer.from('E'), length, fields]));
          return void setTimeout(() => client.destroy(), 100);
        }
        loseAnswer = lose === 'lose the answer';
        upstream.write(chunk);
      });
      upstream.on('data', (chunk) => {
        if (loseAnswer) return void (client.destroy(), upstream.destroy()); // the server has answered, so the commit is done
        client.write(chunk);
      });
      client.on('close', () => upstream.end());
      upstream.on('close', () => setTimeout(() => client.destroy(), 100));
    };
    if (state.hold) held.push(pass);
    else pass();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const u = new URL(url);
  u.search = '';
  u.hostname = '127.0.0.1';
  u.port = String((server.address() as { port: number }).port);
  state.url = u.toString();
  return state;
}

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
  const open = async (url: string, options?: { mode: 'reader' }) => {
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

    it('the server ends the session in answer to the ROLLBACK: not fatal, the caller hears its own error', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const s = await open(via.url);
      via.goodbyeAtRollback = true;
      const failing = s.transaction(async (tx) => {
        await tx.createJob({ repo: 'r', title: 'doomed' });
        throw new Error('the function fails');
      });
      await expect(failing).rejects.toThrow(/^the function fails$/);
      expect(await s.listJobs()).toEqual([]);
    });

    for (const [how, kept] of [['lose the answer', ['unsure']], ['lose the commit', []]] as const) {
      it(`the connection dies at COMMIT (${how}): fatal either way, because the store cannot tell the two apart`, async () => {
        const db = await freshDb();
        const via = await relayTo(db.url);
        const s = await open(via.url);
        via.nextCommit = how;
        const { err } = (await settled(s.transaction((tx) => tx.createJob({ repo: 'r', title: 'unsure' })))) as { err: Error };
        expect(err).toBeInstanceOf(StoreFatalError);
        expect(err.message).toMatch(/COMMIT failed .* what the record holds is unknown/);
        await until('the session to go', async () => (await mainSessions(db.url)).length === 0);
        expect(await titles(db.url)).toEqual(kept);
      });
    }

    it('the lease still fences writes on the new connection', async () => {
      const db = await freshDb();
      const s = await open(db.url);
      const rival = await open(db.url, { mode: 'reader' });
      const { generation } = await s.acquireLease('a', 60_000);
      await queryRows(db.url, `SELECT pg_terminate_backend(pid) ${MAIN} AND pid = (SELECT pid FROM pg_locks WHERE locktype = 'advisory')`);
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
      const closing = s.close();
      via.letGo();
      await closing;
      expect((await call) as { err: Error }).toMatchObject({ err: { message: expect.stringMatching(/closed/) } });
      await open(db.url); // refused if the lock were still held
      expect(await mainSessions(db.url)).toHaveLength(1);
      await expect(s.listJobs()).rejects.toThrow(/closed/);
      expect(via.held).toHaveLength(0);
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
    const running = async (url: string, extra: Partial<KernelOptions> = {}) => {
      const { plugin, box } = probe({ needs: ['jobs.read', 'jobs.write'] });
      const lost: string[] = [];
      const k = kernelWith({
        plugins: [plugin],
        grants: { demo: ['jobs.read', 'jobs.write'] },
        store: await open(url),
        leaseTtlMs: 5_000,
        leaseHeartbeatMs: 200,
        onLeaseLost: (reason) => void lost.push(reason),
        ...extra,
      });
      undo.push(() => k.stop().catch(() => {}));
      await k.start();
      return { k, ctx: box.ctx!, lost };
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

    it('loses the answer to a COMMIT: the call is not made again, and the caller hears that it may have been kept', async () => {
      const db = await freshDb();
      const via = await relayTo(db.url);
      const { k, ctx } = await running(via.url);
      via.nextCommit = 'lose the answer';
      const { err } = (await settled(ctx.jobs.create({ repo: '/r', title: 'one' }))) as { err: Error };
      expect(err).toBeInstanceOf(StoreBrokenError);
      expect(err.message).toMatch(/may or may not have been kept/);
      await sleep(500); // longer than the first waits between tries
      expect(await titles(db.url)).toEqual(['one']); // it had been kept, once
      await expect(k.jobs.list()).rejects.toBeInstanceOf(StoreBrokenError);
      expect(await mainSessions(db.url)).toEqual([]);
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
