import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMonitorPlugin, MAX_FAILS, MAX_SEEN } from '../src/index.ts';
import { fakeCtx, jobId } from './fake.ts';

const MIN = 60_000;

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

async function setup(checks: Array<Record<string, unknown>>, state?: Map<string, unknown>, extra: Record<string, unknown> = {}) {
  const plugin = createMonitorPlugin();
  const k = await fakeCtx(plugin, { config: { checks, ...extra }, ...(state && { state }) });
  return { ...k, plugin, tick: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}
const seenKeys = (state: Map<string, unknown>) => [...state.keys()].filter((key) => key.startsWith('seen:'));

describe('idle check', () => {
  it('alerts on a running job with no event for afterMin, and clears when an event arrives', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }]);
    const J = jobId(1);
    m.setJob(J, 'running');
    await m.deliver('job.status', { from: 'queued', to: 'running' }, J);
    await m.tick(0);
    await m.tick(9 * MIN);
    expect(m.changes()).toEqual([]);
    await m.tick(MIN);
    expect(m.changes()).toEqual([{ name: 'quiet', from: 'ok', to: 'alert', detail: '1 running job quiet for 10 min or more: 00000001' }]);
    await m.tick(5 * MIN);
    expect(m.changes()).toHaveLength(1); // still quiet: no repeat
    await m.deliver('stage.requested', { stage: 'build' }, J);
    await m.tick(MIN);
    expect(m.changes()[1]).toEqual({ name: 'quiet', from: 'alert', to: 'ok', detail: 'no running job quiet for 10 min' });
    await m.plugin.stop!();
  });

  it('counts a running job it never saw an event for from when it first sees it, not from an old record', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }]);
    m.setJob(jobId(2), 'running');
    await m.tick(0);
    await m.tick(9 * MIN);
    expect(m.changes()).toEqual([]);
    await m.tick(MIN);
    expect(m.changes().map((c) => c.to)).toEqual(['alert']);
    await m.plugin.stop!();
  });

  it('names at most five jobs and counts the rest', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 1 }]);
    for (let i = 1; i <= 7; i++) m.setJob(jobId(i), 'running');
    await m.tick(0);
    await m.tick(MIN);
    expect(m.changes()[0]!.detail).toBe('7 running jobs quiet for 1 min or more: 00000001, 00000002, 00000003, 00000004, 00000005 and 2 more');
    await m.plugin.stop!();
  });

  it('a job awaiting approval is not idle', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 1 }]);
    m.setJob(jobId(1), 'awaiting_approval');
    await m.deliver('job.status', { from: 'running', to: 'awaiting_approval' }, jobId(1));
    await m.tick(0);
    await m.tick(30 * MIN);
    expect(m.changes()).toEqual([]);
    expect(seenKeys(m.state)).toEqual([`seen:${jobId(1)}`]);
    await m.plugin.stop!();
  });

  it('drops a job that ended, by its event or, when the event was missed, at the next run', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }]);
    m.setJob(jobId(1), 'running');
    m.setJob(jobId(2), 'running');
    await m.deliver('job.status', { to: 'running' }, jobId(1));
    await m.deliver('job.status', { to: 'running' }, jobId(2));
    expect(seenKeys(m.state)).toHaveLength(2);
    m.setJob(jobId(1), 'done');
    await m.deliver('job.status', { from: 'running', to: 'done' }, jobId(1));
    expect(seenKeys(m.state)).toEqual([`seen:${jobId(2)}`]);
    m.setJob(jobId(2), 'cancelled'); // no event
    await m.tick(0);
    expect(seenKeys(m.state)).toEqual([]);
    await m.plugin.stop!();
  });

  it(`keeps at most ${MAX_SEEN} seen times, dropping the oldest`, async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 10, everyMin: 1440 }]);
    for (let i = 1; i <= MAX_SEEN + 25; i++) {
      await m.deliver('stage.completed', { stage: 'build' }, jobId(i));
      await vi.advanceTimersByTimeAsync(1);
    }
    const keys = seenKeys(m.state);
    expect(keys).toHaveLength(MAX_SEEN);
    expect(keys).not.toContain(`seen:${jobId(1)}`);
    expect(keys).toContain(`seen:${jobId(MAX_SEEN + 25)}`);
    await m.plugin.stop!();
  });

  it('ignores an event whose job id is not id-shaped', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet' }]);
    await m.deliver('stage.completed', {}, '../../etc');
    await m.deliver('stage.completed', {}, 'x'.repeat(100));
    expect(seenKeys(m.state)).toEqual([]);
    await m.plugin.stop!();
  });

  it('is unknown, said once, when the job list cannot be read, and ok again when it can', async () => {
    const m = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }]);
    await m.tick(0);
    m.broken.jobsList = true;
    for (let i = 0; i < 5; i++) await m.tick(MIN);
    m.broken.jobsList = false;
    await m.tick(MIN);
    expect(m.changes()).toEqual([
      { name: 'quiet', from: 'ok', to: 'unknown', detail: 'could not run: the job list could not be read' },
      { name: 'quiet', from: 'unknown', to: 'ok', detail: 'no running job quiet for 10 min' },
    ]);
    await m.plugin.stop!();
  });

  it('gives each restored job a fresh grace period after a restart, so missed events never make a false alert', async () => {
    const state = new Map<string, unknown>();
    const a = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }], state);
    a.setJob(jobId(1), 'running');
    a.setJob(jobId(2), 'running');
    await a.deliver('job.status', { to: 'running' }, jobId(1));
    await a.deliver('job.status', { to: 'running' }, jobId(2));
    await a.plugin.stop!();
    // Down for an hour: the jobs may have sent many events this plugin never saw. Job 2 ended meanwhile, with no event seen.
    await vi.advanceTimersByTimeAsync(60 * MIN);

    const b = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }], state);
    b.setJob(jobId(1), 'running');
    b.setJob(jobId(2), 'done');
    await b.tick(0);
    expect(b.changes()).toEqual([]);
    expect(seenKeys(state)).toEqual([`seen:${jobId(1)}`]);
    await b.plugin.stop!();
  });

  it('still alerts on a restored job that stays silent for afterMin after the restart', async () => {
    const state = new Map<string, unknown>();
    const a = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }], state);
    a.setJob(jobId(1), 'running');
    await a.deliver('job.status', { to: 'running' }, jobId(1));
    await a.plugin.stop!();
    await vi.advanceTimersByTimeAsync(60 * MIN);

    const b = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }], state);
    b.setJob(jobId(1), 'running');
    await b.tick(0);
    await b.tick(9 * MIN);
    expect(b.changes()).toEqual([]);
    await b.tick(MIN);
    expect(b.changes()).toEqual([{ name: 'quiet', from: 'ok', to: 'alert', detail: '1 running job quiet for 10 min or more: 00000001' }]);
    await b.plugin.stop!();
  });

  it('writes nothing to state after stop(), and drops seen times when no idle check and no stale sweep is configured', async () => {
    const state = new Map<string, unknown>();
    const b = await setup([{ type: 'idle', name: 'quiet', afterMin: 10 }], state);
    await b.deliver('job.status', { to: 'running' }, jobId(1));
    await b.plugin.stop!();
    const before = JSON.stringify([...state.entries()]);
    await b.deliver('stage.completed', {}, jobId(3));
    await b.deliver('job.status', { to: 'done' }, jobId(1));
    expect(JSON.stringify([...state.entries()])).toBe(before);

    // The stale-job sweep reads the same seen times, so it is turned off here.
    const c = await setup([{ type: 'error', name: 'errs' }], state, { reflections: { staleJobs: false } });
    expect(seenKeys(state)).toEqual([]);
    await c.plugin.stop!();
  });
});

describe('error check', () => {
  it('alerts at N failed stages within the window, and clears once they age out', async () => {
    const m = await setup([{ type: 'error', name: 'errs', failures: 3, windowMin: 30, everyMin: 1 }]);
    await m.tick(0);
    for (let i = 0; i < 2; i++) await m.deliver('stage.failed', { stage: 'build', error: 'BODYTEXT boom' }, jobId(1));
    await m.deliver('stage.completed', { stage: 'build' }, jobId(1)); // not a failure
    await m.tick(MIN);
    expect(m.changes()).toEqual([]);
    await m.deliver('stage.failed', { stage: 'test' }, jobId(2));
    await m.tick(MIN);
    expect(m.changes()).toEqual([{ name: 'errs', from: 'ok', to: 'alert', detail: '3 failed stages in the last 30 min (alert at 3)' }]);
    await m.tick(30 * MIN);
    expect(m.changes()[1]).toEqual({ name: 'errs', from: 'alert', to: 'ok', detail: '1 failed stage in the last 30 min (alert at 3)' });
    expect(JSON.stringify(m.emitted)).not.toContain('BODYTEXT');
    await m.plugin.stop!();
  });

  it('keeps failure times across a restart, bounded, and only within the longest window', async () => {
    const state = new Map<string, unknown>();
    const a = await setup([{ type: 'error', name: 'errs', failures: 2, windowMin: 10, everyMin: 1440 }], state);
    for (let i = 0; i < MAX_FAILS + 50; i++) await a.deliver('stage.failed', {}, jobId(1));
    expect((state.get('fails') as number[]).length).toBe(MAX_FAILS);
    await a.tick(0);
    expect(a.changes().map((c) => c.to)).toEqual(['alert']);
    await a.plugin.stop!();

    const b = await setup([{ type: 'error', name: 'errs', failures: 2, windowMin: 10 }], state);
    await b.tick(0);
    expect(b.changes()).toEqual([]); // alert was saved before the restart, still alert
    await vi.advanceTimersByTimeAsync(11 * MIN);
    await b.deliver('stage.failed', {}, jobId(1));
    expect((state.get('fails') as number[]).length).toBe(1);
    await b.plugin.stop!();
  });

  it('counts failures when only an error check is configured and the stale sweep is off, without keeping seen times', async () => {
    const m = await setup([{ type: 'error', name: 'errs', failures: 1, windowMin: 5 }], undefined, { reflections: { staleJobs: false } });
    await m.deliver('stage.failed', {}, jobId(1));
    await m.tick(0);
    expect(m.changes().map((c) => c.to)).toEqual(['alert']);
    expect(seenKeys(m.state)).toEqual([]);
    await m.plugin.stop!();
  });
});

describe('several checks', () => {
  it('each has its own timer and state, and stop() clears them all', async () => {
    const m = await setup([
      { type: 'idle', name: 'quiet', afterMin: 5, everyMin: 2 },
      { type: 'error', name: 'errs', failures: 1, windowMin: 60, everyMin: 3 },
    ]);
    await m.tick(0);
    expect(vi.getTimerCount()).toBe(3); // one per check, and the daily reflections
    await m.deliver('stage.failed', {}, jobId(9));
    await m.tick(3 * MIN);
    expect(m.changes()).toEqual([{ name: 'errs', from: 'ok', to: 'alert', detail: '1 failed stage in the last 60 min (alert at 1)' }]);
    await m.plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
  });
});
