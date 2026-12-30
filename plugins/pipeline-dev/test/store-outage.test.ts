import { describe, expect, it } from 'vitest';
import { SqliteStore, type KernelOptions } from '@bulig/core';
import type { Plugin } from '@bulig/plugin-sdk';
import { slowStore } from '../../../packages/core/test/slow-store.ts';
import promiseGate from '../../gate-promise/src/index.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb } from './harness.ts';

const PASS = 'All good.\nVERDICT: PASS';
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => Promise<boolean> | boolean, what: string, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await nap(20);
  }
};
type Out = { type: string; payload: unknown };
type Call = (method: string, args: unknown[]) => boolean;
const event = (type: string, stage?: string): Call => (m, args) => {
  const e = args[0] as { type?: string; payload?: { stage?: string } };
  return m === 'appendEvent' && e.type === type && (stage === undefined || e.payload?.stage === stage);
};

/** A store that is away for `ms`, from the first call `starts` picks: every call in that time throws. `ms` 0 fails that one call. */
function awayFrom(path: string, starts: Call, ms: number) {
  const seen = { hit: false };
  let back = 0;
  const store = slowStore(new SqliteStore(path), {
    before: (m, _n, args) => {
      const first = !seen.hit && starts(m, args);
      if (first) {
        seen.hit = true;
        back = Date.now() + ms;
      }
      if (first || Date.now() < back) throw new Error('disk I/O error');
      return 0;
    },
  });
  return { store, seen };
}

/** Run one job to its end over `store`, saying yes to every question. */
async function run(store: ReturnType<typeof awayFrom>['store'], extra: Partial<KernelOptions> = {}, gate?: Plugin) {
  const github: Out[] = [];
  const human = fakeHuman();
  const plan = gate ? "The plan is ready. I'll follow up with the tests later." : 'ok';
  const k = boot(newDb(), [fakeWorker({ plan, test: PASS, review: PASS }, []), fakeGithub(github), human.plugin, ...(gate ? [gate] : [])], gate ? { stageResultEvent: 'stage.screened' } : {}, { store, ...extra });
  await k.start();
  const job = await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
  let answered = 0;
  const status = async () => (await k.jobs.get(job.id).catch(() => undefined))?.status;
  await until(async () => {
    for (; answered < human.requests.length; answered++) human.grant(job.id, (human.requests[answered]!.payload as { kind: string }).kind);
    return ['done', 'failed'].includes((await status()) ?? '');
  }, 'the job to end');
  return { k, job, github, status };
}
const cleanups = (sent: Out[]) => sent.filter((x) => x.type === 'worktree.cleanup.requested').length;

describe('the store is away for a moment', () => {
  for (const stage of ['plan', 'critique', 'build', 'test', 'review']) {
    for (const ms of [200, 2500]) {
      it(`${ms} ms, as ${stage} is asked for: the job waits for the store and goes on`, async () => {
        const { store, seen } = awayFrom(newDb(), event('stage.requested', stage), ms);
        const { k, job, status } = await run(store);
        await k.bus.idle();
        expect(seen.hit).toBe(true);
        expect(await status()).toBe('done');
        const all = await k.history(job.id);
        // Asked once, whatever the number of tries, and no second attempt was opened.
        expect(all.filter((e) => e.type === 'stage.requested' && (e.payload as { stage: string }).stage === stage)).toHaveLength(1);
        expect((await k.jobs.stages(job.id)).filter((s) => s.name === stage).map((s) => [s.attempt, s.status])).toEqual([[1, 'passed']]);
      }, 40_000);
    }
  }

  it('longer than the tries last: the job fails with the reason, the stage is closed and the worktree is cleaned up', async () => {
    // The tries for the event end first. Closing the stage and failing the job are store calls with tries of their own, and those outlast it.
    const { store, seen } = awayFrom(newDb(), event('stage.requested', 'build'), 1500);
    const { k, job, github, status } = await run(store, { storeRetryMs: 1000 });
    await until(() => cleanups(github) > 0, 'the cleanup request');
    await k.bus.idle();
    expect(seen.hit).toBe(true);
    expect(await status()).toBe('failed');
    expect((await k.jobs.stages(job.id)).filter((s) => s.status === 'running')).toEqual([]);
    expect(cleanups(github)).toBe(1);
    const failed = (await k.history(job.id)).filter((e) => e.type === 'pipeline.failed');
    expect(failed).toHaveLength(1);
    expect((failed[0]!.payload as { reason: string }).reason).toMatch(/^could not announce stage.requested: disk I\/O error/);
  }, 40_000);

  it('for 9 seconds, just under a heartbeat of the lease, as an answer comes in: the job goes on', async () => {
    const { store, seen } = awayFrom(newDb(), event('stage.completed', 'plan'), 9000);
    const { k, job, status } = await run(store);
    await k.bus.idle();
    expect(seen.hit).toBe(true);
    expect(await status()).toBe('done');
    expect((await k.jobs.stages(job.id)).filter((s) => s.status !== 'passed')).toEqual([]);
  }, 60_000);

  it('as the promise gate looks up the jobs a result names: the answer still goes through', async () => {
    let answered = false;
    const { store, seen } = awayFrom(newDb(), (m, args) => {
      if (event('stage.completed', 'plan')(m, args)) answered = true;
      return answered && m === 'listJobs';
    }, 0);
    const { k, job, status } = await run(store, {}, promiseGate);
    await k.bus.idle();
    expect(seen.hit).toBe(true);
    expect(await status()).toBe('done');
    expect((await k.history(job.id)).filter((e) => e.type === 'stage.screened' && (e.payload as { stage: string }).stage === 'plan')).toHaveLength(1);
  }, 40_000);

  it('as the clean-up of a failed job is asked for: it is asked for once the store is back', async () => {
    let failing = false;
    const { store, seen } = awayFrom(newDb(), (m, args) => {
      failing ||= m === 'setJobStatus' && args[1] === 'failed';
      return failing && m === 'setState' && String(args[1]).startsWith('cleanup-asked:');
    }, 300);
    const github: Out[] = [];
    const k = boot(newDb(), [fakeWorker({ plan: () => ({ fail: 'no luck' }) }, []), fakeGithub(github), fakeHuman().plugin], {}, { store });
    await k.start();
    const job = await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
    await until(() => cleanups(github) > 0, 'the cleanup request');
    await k.bus.idle();
    expect(seen.hit).toBe(true);
    expect(cleanups(github)).toBe(1);
    expect((await k.jobs.get(job.id))!.status).toBe('failed');
  });

  for (const type of ['worktree.ready', 'stage.completed', 'commit.done', 'pr.merged']) {
    for (const ms of [0, 300]) {
      it(`${type} cannot be written ${ms ? `for ${ms} ms` : 'once'}: the answer arrives late and the job goes on`, async () => {
        // The plugin that sends an answer does not hear that it was lost, so only the kernel can send it again.
        const { store, seen } = awayFrom(newDb(), event(type), ms);
        const { k, job, status } = await run(store);
        await k.bus.idle();
        expect(seen.hit).toBe(true);
        expect(await status()).toBe('done');
        const all = await k.history(job.id);
        expect(new Set(all.map((e) => e.id)).size).toBe(all.length);
        expect((await k.jobs.stages(job.id)).filter((s) => s.status !== 'passed')).toEqual([]);
      }, 40_000);
    }
  }

  it('as the answer to a stage comes in: the stage does not stay open', async () => {
    // The read that looks for the running stage fails. Its answer has come, so nothing else would ever close it.
    let answered = false;
    const { store, seen } = awayFrom(newDb(), (m, args) => {
      if (event('stage.completed', 'plan')(m, args)) answered = true;
      return answered && m === 'listStages';
    }, 300);
    const { k, job, status } = await run(store);
    await k.bus.idle();
    expect(seen.hit).toBe(true);
    expect(await status()).toBe('done');
    expect((await k.jobs.stages(job.id)).filter((s) => s.status === 'running')).toEqual([]);
  }, 40_000);
});

describe('the store is away for a moment as Bulig starts again', () => {
  for (const method of ['listJobs', 'listStages', 'finishStage', 'getState']) {
    for (const ms of [0, 300]) {
      it(`${method} fails ${ms ? `for ${ms} ms` : 'once'}: no stage of the old run stays open`, async () => {
        const path = newDb();
        const one = boot(newDb(), [fakeWorker({ plan: () => 'hang' }, []), fakeGithub([]), fakeHuman().plugin], {}, { store: new SqliteStore(path) });
        await one.start();
        const job = await one.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
        await until(async () => (await one.jobs.stages(job.id)).some((s) => s.name === 'plan' && s.status === 'running'), 'the plan stage');
        await one.stop();
        const old = (await new SqliteStore(path).listStages(job.id)).find((s) => s.name === 'plan')!;
        expect(old.status).toBe('running');

        const { store, seen } = awayFrom(path, (m) => m === method, ms);
        const github: Out[] = [];
        const human = fakeHuman();
        const two = boot(newDb(), [fakeWorker({ test: PASS, review: PASS }, []), fakeGithub(github), human.plugin], {}, { store });
        await two.start();
        const status = async () => (await two.jobs.get(job.id).catch(() => undefined))?.status;
        await until(async () => human.requests.length > 0 || cleanups(github) > 0, 'the job to go on, or to fail and be cleaned up');
        await two.bus.idle();
        expect(seen.hit).toBe(true);
        expect((await two.jobs.stages(job.id)).find((s) => s.id === old.id)!.status).toBe('failed');
        expect(await status()).toBe('awaiting_approval');
      }, 40_000);
    }
  }
});
