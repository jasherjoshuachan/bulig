import { afterEach, describe, expect, it } from 'vitest';
import { PostgresStore, type Store } from '@bulig/core';
import type { BuligEvent } from '@bulig/plugin-sdk';
import { describePg, usePgServer, type PgDatabase } from '../../../packages/core/test/pg-throwaway.ts';
import { boot, fakeEyes, fakeGithub, fakeHuman, fakeWorker, newDb, settle, type Sent } from './harness.ts';

// ADR 0010, addendum of 19 Oct 2026: the log is delivered a second time inside the same kernel, as a redelivery would do it. A standby
// takeover is not covered here: see ADR 0010 Known limits. The pipeline must not open a second attempt of any stage, because the request for it would be dropped as
// already done and the attempt would sit running with nobody working on it.

const PASS = 'All good.\nVERDICT: PASS';

type Rig = Awaited<ReturnType<typeof rigOn>>;

async function rigOn(options: { store?: Store }) {
  const worker: Sent[] = [];
  const human = fakeHuman();
  const k = boot(newDb(), [fakeWorker({ test: PASS, review: PASS }, worker), fakeGithub([]), human.plugin], {}, options);
  return { k, worker, human };
}

/** Deliver every event in the log to the handlers again, in log order, and wait until they have all finished. */
async function redeliverAll(k: Rig['k']): Promise<BuligEvent[]> {
  const log = await k.bus.replay();
  for (const e of log) {
    (k.bus as unknown as { dispatch(e: BuligEvent): void }).dispatch(e);
    await settle(k);
  }
  return log;
}

const shape = async (k: Rig['k'], jobId: string) => (await k.jobs.stages(jobId)).map((s) => `${s.id}:${s.name}#${s.attempt}:${s.status}`);

async function scenario(r: Rig) {
  await r.k.start();
  await settle(r.k);
  const job = await r.k.jobs.create({ repo: '/repo', title: 'Add multiply', body: 'Add src/multiply.js' });
  await settle(r.k);
  expect((await r.k.jobs.get(job.id))!.status).toBe('awaiting_approval');
  const before = await shape(r.k, job.id);
  const eventsBefore = (await r.k.bus.replay()).map((e) => e.id);

  await redeliverAll(r.k);

  expect(await shape(r.k, job.id)).toEqual(before); // no second attempt of anything, and nothing changed state
  expect((await r.k.bus.replay()).map((e) => e.id)).toEqual(eventsBefore); // nothing new in the log
  // (The fake worker hears stage.requested again, as any listener does. Fencing a worker that is handed a request twice is the worker's job, not the kernel's.)
  const running = (await r.k.jobs.stages(job.id)).filter((s) => s.status === 'running').map((s) => s.name);
  expect(running).toEqual(['approve-plan']); // the only attempt left open is the one a person is deciding on
  return job;
}

describe('pipeline-dev when the whole log is delivered again, on SqliteStore', () => {
  it('opens no stage a second time', async () => {
    await scenario(await rigOn({}));
  });
});

describe('pipeline-dev when the whole log is delivered again after the merge (ADR 0015)', () => {
  it('opens no Eyes stage a second time and asks no second revert question', async () => {
    const human = fakeHuman();
    const eyesSent: { type: string; payload: unknown }[] = [];
    const eyes = { site: { path: '/repo', deploy: { source: 'github', environment: 'Production' }, checks: [{ url: 'https://example.test/' }], settleMs: 0, retryDelayMs: 0 } };
    const k = boot(
      newDb(),
      [fakeWorker({ test: PASS, review: PASS }, []), fakeGithub([], { merged: { mergeSha: 'a'.repeat(40), base: 'main' } }), fakeEyes(eyesSent, { live: [{ kind: 'failing', reason: 'r' }] }), human.plugin],
      { eyes },
    );
    await k.start();
    const job = await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
    await settle(k);
    human.grant(job.id, 'plan');
    await settle(k);
    human.grant(job.id, 'merge');
    await settle(k);
    expect((await k.jobs.get(job.id))!.status).toBe('awaiting_approval');
    const before = await shape(k, job.id);
    const asked = human.requests.length;
    const eventsBefore = (await k.bus.replay()).map((e) => e.id);

    await redeliverAll(k);

    expect(await shape(k, job.id)).toEqual(before);
    const after = await k.bus.replay();
    // The fake Eyes hear live.requested again and answer again, as any listener would; the pipeline writes nothing new.
    expect(after.filter((e) => !eventsBefore.includes(e.id) && e.source !== 'fake-eyes').map((e) => e.type)).toEqual([]);
    expect(human.requests.length).toBeGreaterThanOrEqual(asked); // the fake channel hears the old question again; nothing new was asked
    expect((await k.jobs.stages(job.id)).filter((s) => s.status === 'running').map((s) => s.name)).toEqual(['approve-revert']);
  });
});

describePg('pipeline-dev when the whole log is delivered again, on PostgresStore', () => {
  const server = usePgServer();
  const dbs: PgDatabase[] = [];
  const stores: Store[] = [];
  afterEach(async () => {
    for (const s of stores.splice(0)) await s.close().catch(() => {});
    for (const d of dbs.splice(0)) await d.drop();
  });

  it('opens no stage a second time', async () => {
    const db = await server().newDatabase();
    dbs.push(db);
    const store = await PostgresStore.open(db.url);
    stores.push(store);
    await scenario(await rigOn({ store }));
  });
});
