import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Plugin } from '@bulig/plugin-sdk';
import { createMonitorPlugin, DAILY_FIRST_MS, MAX_LOOP_REPOS } from '../src/index.ts';
import { fakeCtx, jobId } from './fake.ts';

const MS = 1;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-01T00:00:00Z');

beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

interface Opts {
  state?: Map<string, unknown>;
  reflections?: Record<string, unknown>;
  firstReflectMs?: number;
  plugin?: Plugin;
}
/** A monitor with one quiet error check (it runs once a day and sees no failed stage), so only the reflections speak. */
async function setup(o: Opts = {}) {
  const plugin = o.plugin ?? createMonitorPlugin(o.firstReflectMs === undefined ? {} : { firstReflectMs: o.firstReflectMs });
  const config = { checks: [{ type: 'error', name: 'errs', everyMin: 1440 }], ...(o.reflections && { reflections: o.reflections }) };
  const k = await fakeCtx(plugin, { config, ...(o.state && { state: o.state }) });
  return { ...k, plugin, tick: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}
type M = Awaited<ReturnType<typeof setup>>;

describe('stale-job sweep', () => {
  it('lists running and awaiting_approval jobs with no event for exactly 24 hours, not one ms less, and never queued ones', async () => {
    const m = await setup({ firstReflectMs: 0 });
    for (const [n, status] of [[1, 'running'], [2, 'awaiting_approval'], [3, 'queued'], [4, 'running']] as const) m.setJob(jobId(n), status);
    await m.deliver('job.status', { from: 'queued', to: 'running' }, jobId(1));
    await m.tick(0); // the first daily run: job 2 is found in the list, the others were heard from just now
    await m.tick(MS);
    await m.deliver('stage.requested', { stage: 'build' }, jobId(4)); // heard 1 ms later than the rest
    await m.tick(DAY - 2 * MS);
    expect(m.of('monitor.stale')).toEqual([]);
    await m.tick(MS); // T0 + 24 h: the next daily run
    expect(m.of('monitor.stale')).toEqual([
      {
        count: 2,
        jobs: [
          { id: jobId(1), status: 'running', quietHours: 24 },
          { id: jobId(2), status: 'awaiting_approval', quietHours: 24 },
        ],
        summary: '2 jobs with no event for 24 hours or more: 00000001 (running, 24 h), 00000002 (awaiting approval, 24 h). Listed only: nothing was cancelled.',
      },
    ]);
    // Listed, never acted on: the fake job store throws on any write, and nothing but the report was emitted.
    expect(new Set(m.emitted.map((e) => e.type))).toEqual(new Set(['monitor.stale']));
    await m.plugin.stop!();
  });

  it('drops a job from the list once an event for it arrives, and reports nothing when nothing is stale', async () => {
    const m = await setup({ firstReflectMs: 0 });
    m.setJob(jobId(1), 'awaiting_approval');
    m.setJob(jobId(2), 'running');
    await m.deliver('job.status', { to: 'running' }, jobId(2));
    await m.tick(DAY);
    expect(m.of('monitor.stale').map((p) => p.count)).toEqual([2]);
    await m.tick(HOUR);
    await m.deliver('stage.completed', { stage: 'build' }, jobId(2));
    m.setJob(jobId(1), 'done'); // its end event was missed
    await m.tick(DAY - HOUR);
    expect(m.of('monitor.stale')).toHaveLength(1); // job 2 was heard 23 hours ago, job 1 ended
    await m.plugin.stop!();
  });

  it('lists a job found waiting since the day before, at the first run, from its time in the job store', async () => {
    const m = await setup();
    m.setJob(jobId(7), 'awaiting_approval', { updatedAt: new Date(T0 - 25 * HOUR).toISOString() });
    await m.tick(DAILY_FIRST_MS);
    expect(m.of('monitor.stale')).toEqual([expect.objectContaining({ count: 1, jobs: [{ id: jobId(7), status: 'awaiting_approval', quietHours: 25 }] })]);
    await m.plugin.stop!();
  });

  it('a restart does not start the 24 hours again: the time an event last arrived is kept', async () => {
    const state = new Map<string, unknown>();
    const a = await setup({ state, firstReflectMs: 0 });
    a.setJob(jobId(1), 'running');
    await a.deliver('job.status', { to: 'running' }, jobId(1));
    await a.tick(0);
    await a.plugin.stop!();
    await vi.advanceTimersByTimeAsync(2 * HOUR);

    const b = await setup({ state, firstReflectMs: 0 });
    b.setJob(jobId(1), 'running', { updatedAt: new Date(T0).toISOString() });
    await b.tick(DAY - 2 * HOUR);
    expect(b.of('monitor.stale')).toEqual([expect.objectContaining({ count: 1, jobs: [{ id: jobId(1), status: 'running', quietHours: 24 }] })]);
    await b.plugin.stop!();
  });

  it('reports nothing, and says why in the log, when the job list cannot be read', async () => {
    const m = await setup({ firstReflectMs: 0 });
    m.setJob(jobId(1), 'awaiting_approval', { updatedAt: new Date(T0 - 2 * DAY).toISOString() });
    m.broken.jobsList = true;
    await m.tick(0);
    expect(m.of('monitor.stale')).toEqual([]);
    expect(m.warns.join('\n')).toMatch(/stale-job sweep could not read the job list/);
    await m.plugin.stop!();
  });
});

describe('failure-loop detector', () => {
  const SHOP = '/srv/work/shop';
  const BLOG = '/srv/work/blog';
  let n = 0;
  beforeEach(() => void (n = 0));
  /** A job on `repo` with `title` ends `to`. Returns its id. */
  async function end(m: M, repo: string, title: string, to: 'done' | 'failed' | 'cancelled'): Promise<string> {
    const id = jobId(++n);
    m.setJob(id, to, { repo, title });
    await m.deliver('job.status', { from: 'running', to }, id);
    return id;
  }
  const TITLE = 'Fix the zebrafix footer links';
  const loopsKept = (m: M) => [...m.state.keys()].filter((k) => k.startsWith('loop:'));

  it('reports three failed jobs in a row on one repo with similar titles, by ids, alias and counts only', async () => {
    const m = await setup({ firstReflectMs: DAY });
    const ids = [await end(m, SHOP, TITLE, 'failed'), await end(m, SHOP, 'fix zebrafix footer links again', 'failed'), await end(m, SHOP, 'FIX THE ZEBRAFIX FOOTER', 'failed')];
    await m.tick(DAY);
    expect(m.of('monitor.loop')).toEqual([
      { repo: 'shop', jobs: ids, streak: 3, summary: '3 failed jobs in a row on repo shop, the last 3 with similar task titles: 00000001, 00000002, 00000003. Reported only: nothing was paused.' },
    ]);
    // No title text, and nothing cut from one, leaves the plugin or is kept in its state.
    expect(JSON.stringify(m.emitted).toLowerCase()).not.toContain('zebrafix');
    expect(JSON.stringify([...m.state.entries()]).toLowerCase()).not.toContain('zebrafix');
    expect(JSON.stringify([...m.state.entries()])).not.toContain(SHOP);
    await m.plugin.stop!();
  });

  it('a success resets the run; a cancelled job neither resets nor extends it; another repo does not break it', async () => {
    const m = await setup({ firstReflectMs: DAY });
    await end(m, SHOP, TITLE, 'failed');
    await end(m, SHOP, TITLE, 'failed');
    await end(m, SHOP, TITLE, 'done');
    await end(m, SHOP, TITLE, 'failed');
    await end(m, SHOP, TITLE, 'failed');
    await m.tick(DAY);
    expect(m.of('monitor.loop')).toEqual([]);
    await end(m, SHOP, TITLE, 'cancelled');
    await end(m, BLOG, TITLE, 'failed');
    const third = await end(m, SHOP, TITLE, 'failed');
    await m.tick(DAY);
    expect(m.of('monitor.loop')).toEqual([expect.objectContaining({ repo: 'shop', jobs: [jobId(4), jobId(5), third], streak: 3 })]);
    await m.plugin.stop!();
  });

  it('does not report failures whose titles share less than half their words, or a run with a job that is gone', async () => {
    const m = await setup({ firstReflectMs: DAY });
    await end(m, SHOP, 'Fix the footer links', 'failed');
    await end(m, SHOP, 'Add a CSV export', 'failed');
    await end(m, SHOP, 'Fix the footer links', 'failed');
    await end(m, BLOG, TITLE, 'failed');
    const gone = await end(m, BLOG, TITLE, 'failed');
    await end(m, BLOG, TITLE, 'failed');
    m.removeJob(gone);
    await m.tick(DAY);
    expect(m.of('monitor.loop')).toEqual([]);
    await m.plugin.stop!();
  });

  it('reports one run once, and again when a fourth similar failure moves it on', async () => {
    const m = await setup({ firstReflectMs: DAY });
    for (let i = 0; i < 3; i++) await end(m, SHOP, TITLE, 'failed');
    await m.tick(DAY);
    await m.tick(DAY);
    expect(m.of('monitor.loop')).toHaveLength(1);
    await end(m, SHOP, TITLE, 'failed');
    await m.tick(DAY);
    expect(m.of('monitor.loop').map((p) => [p.jobs, p.streak])).toEqual([
      [[jobId(1), jobId(2), jobId(3)], 3],
      [[jobId(2), jobId(3), jobId(4)], 4],
    ]);
    await m.plugin.stop!();
  });

  it(`keeps runs for at most ${MAX_LOOP_REPOS} repos, dropping the one that failed longest ago, and none once a repo succeeds`, async () => {
    const m = await setup({ firstReflectMs: DAY });
    for (let i = 0; i < MAX_LOOP_REPOS + 5; i++) {
      await end(m, `/srv/work/r${i}`, TITLE, 'failed');
      await vi.advanceTimersByTimeAsync(MS);
    }
    expect(loopsKept(m)).toHaveLength(MAX_LOOP_REPOS);
    await end(m, `/srv/work/r${MAX_LOOP_REPOS + 4}`, TITLE, 'done');
    expect(loopsKept(m)).toHaveLength(MAX_LOOP_REPOS - 1);
    await m.plugin.stop!();
  });

  it('keeps and drops nothing when turned off, and clears what an earlier run kept', async () => {
    const state = new Map<string, unknown>();
    const a = await setup({ state, firstReflectMs: DAY });
    await end(a, SHOP, TITLE, 'failed');
    expect(loopsKept(a)).toHaveLength(1);
    await a.plugin.stop!();
    const b = await setup({ state, reflections: { failureLoops: false } });
    expect(loopsKept(b)).toEqual([]);
    await end(b, SHOP, TITLE, 'failed');
    expect(loopsKept(b)).toEqual([]);
    await b.plugin.stop!();
  });

  it('a job that ends while a run is being judged wins: the old run is neither reported nor written back', async () => {
    const m = await setup({ firstReflectMs: DAY });
    for (let i = 0; i < 3; i++) await end(m, SHOP, TITLE, 'failed');
    const get = m.ctx.jobs.get;
    let once = false;
    m.ctx.jobs.get = async (id) => {
      if (!once) {
        once = true;
        await end(m, SHOP, TITLE, 'done'); // the repo passes while the sweep reads the first title
      }
      return get(id);
    };
    await m.tick(DAY);
    expect(m.of('monitor.loop')).toEqual([]);
    expect(loopsKept(m)).toEqual([]);
    await m.plugin.stop!();
  });

  it('skips a job it cannot read, with a line in the log', async () => {
    const m = await setup({ firstReflectMs: DAY });
    m.broken.jobsGet = true;
    await end(m, SHOP, TITLE, 'failed');
    expect(loopsKept(m)).toEqual([]);
    expect(m.warns.join('\n')).toMatch(/could not be read, so its end is not counted/);
    await m.plugin.stop!();
  });
});

describe('the daily timer', () => {
  it('stop() clears it with the check timers, and a monitor with both reflections off sets none', async () => {
    const m = await setup();
    expect(vi.getTimerCount()).toBe(2); // the error check and the daily reflections
    await m.plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
    const off = await setup({ reflections: { staleJobs: false, failureLoops: false } });
    expect(vi.getTimerCount()).toBe(1);
    await off.plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a restart does not run the day again, and a register() without stop() leaves one timer, not two', async () => {
    const state = new Map<string, unknown>();
    const plugin = createMonitorPlugin();
    const waiting = { updatedAt: new Date(T0 - 2 * DAY).toISOString() };
    const a = await setup({ state, plugin });
    a.setJob(jobId(1), 'awaiting_approval', waiting);
    await a.tick(DAILY_FIRST_MS);
    expect(a.of('monitor.stale')).toHaveLength(1);
    await plugin.stop!();
    await vi.advanceTimersByTimeAsync(2 * HOUR);

    // The same plugin started again, twice over with no stop() in between, as a careless host might.
    await setup({ state, plugin });
    const b = await setup({ state, plugin });
    b.setJob(jobId(1), 'awaiting_approval', waiting);
    expect(vi.getTimerCount()).toBe(2); // one error check timer (by name) and one daily timer
    await b.tick(DAILY_FIRST_MS);
    expect(b.of('monitor.stale')).toEqual([]); // the day already ran before the restart
    await b.tick(DAY - 2 * HOUR - 2 * DAILY_FIRST_MS);
    expect(b.of('monitor.stale')).toEqual([]);
    await b.tick(DAILY_FIRST_MS); // a day after the first run
    expect(b.of('monitor.stale')).toHaveLength(1);
    await b.tick(DAY);
    expect(b.of('monitor.stale')).toHaveLength(2); // once a day, never twice
    await plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
  });
});
