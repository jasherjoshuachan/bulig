import { describe, expect, it } from 'vitest';
import type { Job, Stage } from '@bulig/plugin-sdk';
import { gate, slowStore } from '../../../packages/core/test/slow-store.ts';
import { ADAPTERS, addWorktree, bootGateway, bootPipeline, makeDriver, makeWorld, post, sleep, TOKENS, waitFor, type BootOptions } from './support.ts';

// A stage that waits for a worker when its job is cancelled or fails is closed then, not when a worker next asks for one. With every
// slot taken, or no worker connected, that could be never, and the job folder is not cleaned up while a stage is open.
// The races are forced: one read of the record is held with gate(), and the cancel is queued behind it.

const DID_NOT_START = 'the job is cancelled, so the stage did not start';

for (const adapter of ADAPTERS) {
  describe.skipIf(adapter.skip)(`a queued stage of a job that ended, ${adapter.name}`, () => {
    async function rig(o: BootOptions = {}) {
      const world = makeWorld();
      const real = await adapter.open();
      /** The next getJob of the record waits for this gate. Only that one: calls behind it in the queue go on when it does. */
      let held: ReturnType<typeof gate> | undefined;
      /** The next listStages of the record fails, once. */
      let failStages = false;
      const store = slowStore(real, {
        before: (method) => {
          if (method === 'listStages' && failStages) {
            failStages = false;
            return Promise.reject(new Error('read lost'));
          }
          if (method !== 'getJob' || !held) return 0;
          const g = held;
          held = undefined;
          return g.hold();
        },
      });
      const driver = makeDriver();
      const boot = await bootGateway(store, { plugins: [driver.plugin], ...o });
      const newJob = async (title: string): Promise<{ job: Job; cwd: string }> => {
        const job = await boot.k.jobs.create({ repo: world.repo, title });
        return { job, cwd: addWorktree(world.repo, job.id) };
      };
      const failed = (job: Job) => driver.events.filter((e) => e.type === 'stage.failed' && e.jobId === job.id).map((e) => e.payload);
      const claim = (signal?: AbortSignal) =>
        fetch(`${boot.url}/claim`, { method: 'POST', headers: { authorization: `Bearer ${TOKENS.mac}` }, body: JSON.stringify({ workerId: 'mac', slots: 2 }), ...(signal && { signal }) });
      /** Everything written so far is delivered and every handler started for it has returned. */
      const settled = async () => {
        await boot.k.bus.idle();
        await boot.k.bus.idle();
      };
      return { ...boot, store, driver, newJob, failed, claim, settled, holdNextJobRead: () => (held = gate()), failNextStagesRead: () => void (failStages = true) };
    }

    it('is closed when the job is cancelled, with no worker asking, and only that job\'s stage is', async () => {
      const r = await rig();
      const a = await r.newJob('cancelled');
      const b = await r.newJob('goes on');
      await r.driver.ask(a.job, a.cwd, 'build', 'edit');
      const other = await r.driver.ask(b.job, b.cwd, 'plan');
      await r.settled(); // both are queued
      await r.k.jobs.setStatus(a.job.id, 'cancelled');
      await r.settled();
      expect(r.failed(a.job)).toEqual([{ stage: 'build', error: DID_NOT_START }]);
      expect(r.failed(b.job)).toEqual([]);
      const got = await r.claim();
      expect(got.status).toBe(200);
      expect(((await got.json()) as { stageId: string }).stageId).toBe(other);
    });

    it('is closed when the job fails', async () => {
      const r = await rig();
      const { job, cwd } = await r.newJob('fails');
      await r.driver.ask(job, cwd, 'plan');
      await r.settled();
      await r.k.jobs.setStatus(job.id, 'failed');
      await r.settled();
      expect(r.failed(job)).toEqual([{ stage: 'plan', error: 'the job is failed, so the stage did not start' }]);
    });

    it('is closed once: the same job.status delivered again, and a claim after it, change nothing', async () => {
      const r = await rig({ gateway: { claimWaitMs: 100 } });
      const { job, cwd } = await r.newJob('told twice');
      await r.driver.ask(job, cwd, 'plan');
      await r.settled();
      await r.k.jobs.setStatus(job.id, 'cancelled');
      await r.settled();
      await r.k.bus.emit({ type: 'job.status', source: 'kernel', jobId: job.id, payload: { from: 'running', to: 'cancelled' } });
      await r.settled();
      expect((await r.claim()).status).toBe(204);
      expect(r.failed(job)).toHaveLength(1);
    });

    it('is closed when it is asked for after the job was cancelled', async () => {
      const r = await rig();
      const { job, cwd } = await r.newJob('asked for late');
      await r.k.jobs.setStatus(job.id, 'cancelled');
      await r.settled();
      await r.driver.ask(job, cwd, 'plan');
      await r.settled();
      expect(r.failed(job)).toEqual([{ stage: 'plan', error: DID_NOT_START }]);
    });

    it('is closed when it is asked for after its job ended unheard: the status is read too', async () => {
      const r = await rig();
      const { job, cwd } = await r.newJob('ended unheard');
      // In the record only: written past the kernel, so no job.status event tells the gateway.
      await r.store.setJobStatus(job.id, 'cancelled');
      await r.driver.ask(job, cwd, 'plan');
      await r.settled();
      expect(r.failed(job)).toEqual([{ stage: 'plan', error: DID_NOT_START }]);
    });

    it('is closed when the cancel lands while it is being queued, after its job was read as live (order forced)', async () => {
      const r = await rig();
      const { job, cwd } = await r.newJob('cancelled while queueing');
      const read = r.holdNextJobRead(); // the gateway's read of the job, for the stage.requested below
      await r.driver.ask(job, cwd, 'plan');
      await read.entered;
      const cancelled = r.k.jobs.setStatus(job.id, 'cancelled'); // behind that read, ahead of the read of the stage
      read.release();
      await cancelled;
      await r.settled();
      expect(r.failed(job)).toEqual([{ stage: 'plan', error: DID_NOT_START }]);
    });

    it('a cancel at the moment a worker claims it: the claim gets nothing and the stage is closed once (order forced)', async () => {
      const r = await rig({ gateway: { claimWaitMs: 10_000 } });
      const { job, cwd } = await r.newJob('cancelled at the claim');
      await r.driver.ask(job, cwd, 'build', 'edit');
      await r.settled();
      const read = r.holdNextJobRead(); // the read made for the claim: the stage is out of the queue and in nobody's hands
      const got = r.claim();
      await read.entered;
      const cancelled = r.k.jobs.setStatus(job.id, 'cancelled');
      read.release();
      await cancelled;
      expect((await got).status).toBe(204);
      await r.settled();
      expect(r.failed(job)).toEqual([{ stage: 'build', error: DID_NOT_START }]);
    });

    it('is closed when the worker that claimed it hangs up and the cancel lands in the same moment (order forced)', async () => {
      const r = await rig({ gateway: { claimWaitMs: 10_000 } });
      const { job, cwd } = await r.newJob('cancelled as the worker left');
      await r.driver.ask(job, cwd, 'plan');
      await r.settled();
      const read = r.holdNextJobRead();
      const gone = new AbortController();
      const first = r.claim(gone.signal).then(() => 'answered', () => 'hung up');
      await read.entered;
      gone.abort();
      expect(await first).toBe('hung up');
      await sleep(200); // the kernel sees the closed connection
      const cancelled = r.k.jobs.setStatus(job.id, 'cancelled');
      read.release();
      await cancelled;
      // Nobody asks again. The stage goes back to the queue after the cancel was heard, and must not wait there.
      await waitFor(() => r.failed(job).length > 0, 10_000, 'the stage to close');
      await r.settled();
      expect(r.failed(job)).toEqual([{ stage: 'plan', error: DID_NOT_START }]);
    });

    it('is closed when the read made for a claim fails and the cancel landed during it (order forced)', async () => {
      const r = await rig({ gateway: { claimWaitMs: 10_000 }, kernel: { storeRetryMs: 0 } });
      const { job, cwd } = await r.newJob('cancelled as the read was lost');
      await r.driver.ask(job, cwd, 'plan');
      await r.settled();
      const read = r.holdNextJobRead(); // the claim's read of the job; its read of the stage comes after the cancel, and fails
      const gone = new AbortController();
      const first = r.claim(gone.signal).then(() => 'answered', () => 'hung up');
      await read.entered;
      gone.abort();
      expect(await first).toBe('hung up');
      await sleep(200); // the kernel sees the closed connection, so no open claim is left to pick the stage up again
      const cancelled = r.k.jobs.setStatus(job.id, 'cancelled');
      r.failNextStagesRead();
      read.release();
      await cancelled;
      await waitFor(() => r.failed(job).length > 0, 10_000, 'the stage to close');
      await r.settled();
      expect(r.log.join('\n')).toMatch(/could not read job .* read lost/); // it went back to the queue by that path
      expect(r.failed(job)).toEqual([{ stage: 'plan', error: DID_NOT_START }]);
    });

    it('is kept, and closed at the next claim, when closing it cannot be written', async () => {
      const world = makeWorld();
      const real = await adapter.open();
      let refuse = true;
      let refused = 0;
      const store = slowStore(real, {
        before: (method, _n, args) => {
          if (method !== 'appendEvent' || !refuse || (args[0] as { type: string }).type !== 'stage.failed') return 0;
          refused++;
          return Promise.reject(new Error('disk full'));
        },
      });
      const driver = makeDriver();
      const { k, url } = await bootGateway(store, { plugins: [driver.plugin], gateway: { claimWaitMs: 200 }, kernel: { storeRetryMs: 0 } });
      const job = await k.jobs.create({ repo: world.repo, title: 'a write is lost' });
      await driver.ask(job, addWorktree(world.repo, job.id), 'plan');
      await k.bus.idle();
      await k.jobs.setStatus(job.id, 'cancelled');
      await k.bus.idle();
      expect(refused).toBe(1); // tried once, not in a loop
      refuse = false;
      expect((await post(url, '/claim', TOKENS.mac, { workerId: 'mac', slots: 1 })).status).toBe(204);
      await k.bus.idle();
      expect(driver.events.filter((e) => e.type === 'stage.failed').map((e) => e.payload)).toEqual([{ stage: 'plan', error: DID_NOT_START }]);
    });

    it('with the real pipeline and no worker connected: the plan stage closes and the job folder is cleaned up', async () => {
      const r = await bootPipeline(await adapter.open(), { gateway: { localSlots: 0 } });
      const job = await r.k.jobs.create({ repo: r.world.repo, title: 'Never picked up' });
      await waitFor(() => r.events.some((e) => e.type === 'stage.requested' && e.jobId === job.id), 60_000, 'the plan to be asked for');
      await r.k.bus.idle();
      await r.k.jobs.setStatus(job.id, 'cancelled');
      const cleaned = async () => (await r.k.history(job.id)).some((e) => e.type === 'worktree.cleaned');
      await waitFor(cleaned, 15_000, 'the job folder to be cleaned up');
      const stages: Stage[] = await r.k.jobs.stages(job.id);
      expect(stages.map((s) => [s.name, s.status])).toEqual([['worktree', 'passed'], ['plan', 'failed']]);
      expect((await r.k.jobs.get(job.id))!.status).toBe('cancelled');
    });
  });
}
