import { afterEach, describe, expect, it, vi } from 'vitest';
import { definePlugin, type PluginContext } from '@bulig/plugin-sdk';
import { SqliteStore, createKernel, type Kernel, type KernelOptions } from '../src/index.ts';
import { slowStore } from './slow-store.ts';
import { tempDb } from './helpers.ts';

const kernels: Kernel[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
});

type Fail = (method: string, args: unknown[]) => unknown;

/** A kernel with one plugin. `fail` returns what a store call throws, or nothing to let it through. */
async function rig(fail: Fail, extra: Partial<KernelOptions> = {}) {
  const calls: string[] = [];
  const store = slowStore(new SqliteStore(tempDb()), {
    before: (m, _n, args) => {
      calls.push(m);
      const err = fail(m, args);
      if (err) throw err;
      return 0;
    },
  });
  let ctx!: PluginContext;
  const got: string[] = [];
  const plugin = definePlugin({
    manifest: { name: 'demo', version: '0.1.0', sdk: '1', description: 'test', subscribes: ['in', 'out.*'], emits: ['out.a', 'out.b'], needs: [] },
    register(c) {
      ctx = c;
      c.on('out.*', (e) => void got.push(e.type));
      c.on('in', async () => {
        c.emit('out.a', { n: 1 });
        await c.emitCommitted('out.b', { n: 2 });
      });
    },
  });
  const k = createKernel({ dbPath: tempDb(), plugins: [plugin], enabled: ['demo'], store, logger: { debug() {}, info() {}, warn() {}, error() {} }, ...extra });
  kernels.push(k);
  await k.start();
  return { k, ctx, calls, got };
}
/** Fails the first `n` calls `which` picks. */
const first = (n: number, which: Fail): Fail => (m, args) => (which(m, args) && n-- > 0 ? new Error('disk I/O error') : undefined);
const type = (args: unknown[]) => (args[0] as { type?: string }).type;

describe('a plugin store call rides out a short outage (ADR 0027)', () => {
  it('every kind of call a plugin has is tried again', async () => {
    const seen = new Set<string>();
    const { k, ctx } = await rig((m) => {
      if (['createJob', 'getJob', 'listJobs', 'startStage', 'listStages', 'finishStage', 'setJobStatus', 'setState', 'getState', 'listState', 'deleteState'].includes(m) && !seen.has(m)) {
        seen.add(m);
        return new Error('disk I/O error');
      }
      return undefined;
    });
    const job = await ctx.jobs.create({ repo: '/r', title: 't' });
    expect((await ctx.jobs.get(job.id))!.id).toBe(job.id);
    expect(await ctx.jobs.list()).toHaveLength(1);
    const stage = await ctx.jobs.startStage(job.id, 'build');
    expect(await ctx.jobs.stages(job.id)).toHaveLength(1);
    await ctx.jobs.finishStage(stage.id, 'passed');
    await ctx.jobs.setStatus(job.id, 'running');
    await ctx.state.set('a', 1);
    expect(await ctx.state.get('a')).toBe(1);
    expect(await ctx.state.list('a')).toHaveLength(1);
    expect(await ctx.state.delete('a')).toBe(true);
    expect(seen.size).toBe(11);
    expect((await k.history(job.id)).filter((e) => e.type === 'job.created')).toHaveLength(1);
  });

  it('a call that asks for something the record cannot do is made once, and the caller hears at once', async () => {
    const { ctx, calls } = await rig(() => undefined);
    const t0 = Date.now();
    await expect(ctx.jobs.setStatus('no-such-job', 'running')).rejects.toThrow(/No such job/);
    await expect(ctx.jobs.finishStage('no-such-stage', 'passed')).rejects.toThrow(/No such stage/);
    await expect(ctx.state.set('a', 1n)).rejects.toThrow();
    await expect(ctx.state.set('a\u0000', 1)).rejects.toThrow(/NUL/);
    await expect(ctx.jobs.startStage('no-such-job', 'build')).rejects.toThrow();
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(calls.filter((m) => m === 'startStage')).toHaveLength(1);
  });

  it('a late try never lands on top of a newer write to the same key', async () => {
    const { ctx } = await rig(first(1, (m, args) => m === 'setState' && args[1] === 'offset'));
    const old = ctx.state.set('offset', 41).then(() => 'ok', (e: Error) => e.message);
    await ctx.state.set('offset', 42);
    expect(await old).toBe('disk I/O error');
    expect(await ctx.state.get('offset')).toBe(42);
  });

  it('the tries end, and the caller hears the error', async () => {
    const { ctx } = await rig(first(1000, (m) => m === 'getState'), { storeRetryMs: 300 });
    await expect(ctx.state.get('a')).rejects.toThrow('disk I/O error');
  });

  // A renewal that never answers counts as failed a whole heartbeat after it began, so the kernel can outlive an outage of almost two.
  for (const [heartbeat, lease] of [[10_000, {}], [30_000, { leaseTtlMs: 120_000, leaseHeartbeatMs: 30_000 }], [60_000, { leaseTtlMs: 120_000, leaseHeartbeatMs: 60_000 }]] as const) {
    it(`the tries outlast two heartbeats of ${heartbeat} ms, the longest the kernel can live without its store`, async () => {
      let back = 0;
      const { ctx } = await rig((m, args) => (m === 'getState' && args[0] === 'demo' && Date.now() < back ? new Error('disk I/O error') : undefined), lease);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      try {
        back = Date.now() + heartbeat * 2;
        const got = ctx.state.get('a').then(() => 'ok', (e: Error) => e.message);
        await vi.advanceTimersByTimeAsync(heartbeat * 2 + 5_000);
        expect(await got).toBe('ok');
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it('storeRetryMs 0: the first failure is the answer', async () => {
    const { ctx } = await rig(first(1, (m, args) => m === 'getState' && args[0] === 'demo'), { storeRetryMs: 0 });
    await expect(ctx.state.get('a')).rejects.toThrow('disk I/O error');
    expect(await ctx.state.get('a')).toBeUndefined();
  });

  for (const lost of ['out.a', 'out.b']) {
    it(`${lost} written on a later try has the id it would have had, so a replay of its cause writes nothing new`, async () => {
      const ids = async (fail: Fail) => {
        const { k, got } = await rig(fail);
        await k.bus.emit({ id: 'cause-1', type: 'in', source: 'test', payload: {} });
        await k.bus.idle();
        expect([...got].sort()).toEqual(['out.a', 'out.b']);
        return Object.fromEntries((await k.bus.replay()).filter((e) => e.type.startsWith('out.')).map((e) => [e.type, e.id]));
      };
      expect(await ids(first(2, (m, args) => m === 'appendEvent' && type(args) === lost))).toEqual(await ids(() => undefined));
    });
  }

  it('an event that no try could write is reported, once', async () => {
    const errors: string[] = [];
    const { k, ctx } = await rig(first(1000, (m, args) => m === 'appendEvent' && type(args) === 'out.a'), {
      storeRetryMs: 200,
      logger: { debug() {}, info() {}, warn() {}, error: (m: string, err?: unknown) => void errors.push(`${m}: ${String(err)}`) },
    });
    ctx.emit('out.a', {});
    await k.bus.idle();
    await new Promise((r) => setTimeout(r, 20));
    expect(errors.filter((e) => /disk I\/O error/.test(e))).toHaveLength(1);
  });
});
