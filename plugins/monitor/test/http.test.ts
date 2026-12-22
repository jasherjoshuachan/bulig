import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMonitorPlugin, MAX_BODY_BYTES, screenDetail } from '../src/index.ts';
import { fakeCtx, scriptedFetch, streamOf } from './fake.ts';

const MIN = 60_000;
const URL_A = 'https://example.com/health';

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

async function setup(check: Record<string, unknown> = {}, state?: Map<string, unknown>) {
  const f = scriptedFetch();
  const plugin = createMonitorPlugin({ fetch: f.fn });
  const k = await fakeCtx(plugin, { config: { checks: [{ name: 'site', url: URL_A, everyMin: 1, ...check }] }, ...(state && { state }) });
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  return { ...k, f, plugin, tick };
}

describe('http checks', () => {
  it('says nothing for a first ok, then only on each change of state', async () => {
    const m = await setup();
    m.f.push({ status: 200 }, { status: 200 }, { status: 503 }, { status: 503 }, { status: 503 }, { status: 200 }, { status: 200 });
    await m.tick(0);
    for (let i = 0; i < 6; i++) await m.tick(MIN);
    expect(m.f.calls).toHaveLength(7);
    expect(m.changes()).toEqual([
      { name: 'site', from: 'ok', to: 'alert', detail: 'answered 503, expected 200' },
      { name: 'site', from: 'alert', to: 'ok', detail: 'answered 200' },
    ]);
    await m.plugin.stop!();
  });

  it('says a first state that is not ok, from "new"', async () => {
    const m = await setup({ expectStatus: 204 });
    await m.tick(0);
    expect(m.changes()).toEqual([{ name: 'site', from: 'new', to: 'alert', detail: 'answered 200, expected 204' }]);
    await m.plugin.stop!();
  });

  it('a check that cannot run is unknown, said once while it stays unknown, never alert', async () => {
    const m = await setup();
    const refused = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect refused to a host'), { code: 'ECONNREFUSED' }) });
    m.f.push({ status: 200 }, { error: refused }, { error: refused }, { error: new Error('weird: <html>secret page</html>') }, { status: 200 });
    await m.tick(0);
    for (let i = 0; i < 4; i++) await m.tick(MIN);
    expect(m.changes()).toEqual([
      { name: 'site', from: 'ok', to: 'unknown', detail: 'no answer (ECONNREFUSED)' },
      { name: 'site', from: 'unknown', to: 'ok', detail: 'answered 200' },
    ]);
    expect(m.changes().every((c) => c.to !== 'alert')).toBe(true);
    await m.plugin.stop!();
  });

  it('a request past its timeout is unknown, and runs of one check never overlap', async () => {
    const m = await setup({ timeoutMs: 1000 });
    m.f.push('hang');
    await m.tick(0);
    expect(m.f.calls).toHaveLength(1);
    await m.tick(1000);
    expect(m.changes()).toEqual([{ name: 'site', from: 'new', to: 'unknown', detail: 'no answer: timed out after 1 s' }]);
    expect(m.f.calls[0]!.init.signal!.aborted).toBe(true);
    await m.plugin.stop!();
  });

  it('a request that never settles, even when aborted, holds its check: no second run starts on top of it', async () => {
    const m = await setup({ timeoutMs: 1000 });
    m.f.push('hang-forever');
    await m.tick(0);
    for (let i = 0; i < 10; i++) await m.tick(MIN);
    expect(m.f.calls).toHaveLength(1);
    await m.plugin.stop!();
  });

  it('matches expectText within the first 256 KB only, and stops reading there', async () => {
    const m = await setup({ expectText: 'MARKER' });
    const far = 'a'.repeat(MAX_BODY_BYTES + 10) + 'MARKER';
    m.f.push({ status: 200, body: 'MARKER at the top' }, { status: 200, body: far }, { status: 200, body: `${'b'.repeat(MAX_BODY_BYTES - 6)}MARKER` });
    await m.tick(0);
    await m.tick(MIN);
    await m.tick(MIN);
    expect(m.changes()).toEqual([
      { name: 'site', from: 'ok', to: 'alert', detail: 'answered 200, expected text not found in the first 256 KB' },
      { name: 'site', from: 'alert', to: 'ok', detail: 'answered 200 with the expected text' },
    ]);
    await m.plugin.stop!();

    // The reader takes no more than the cap plus one chunk of a 1 MB body.
    const counter = { pulled: 0 };
    const plugin = createMonitorPlugin({ fetch: async () => new Response(streamOf('x'.repeat(1_000_000), 16 * 1024, counter), { status: 200 }) });
    const k = await fakeCtx(plugin, { config: { checks: [{ name: 'big', url: URL_A, expectText: 'zzz' }] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(counter.pulled).toBeLessThanOrEqual(MAX_BODY_BYTES + 16 * 1024);
    expect(k.changes()[0]).toMatchObject({ to: 'alert' });
    await plugin.stop!();
  });

  it('never puts response text in detail, even when the body holds credentials or the error message does', async () => {
    const secret = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    const m = await setup({ expectText: 'healthy' });
    const leaky = `<html>BODYTEXT ${secret} password=hunter2hunter2</html>`;
    m.f.push(
      { status: 200, body: leaky },
      { status: 500, body: leaky },
      { error: Object.assign(new Error(`BODYTEXT ${secret}`), { code: 'not a code; BODYTEXT' }) },
      { status: 200, body: `healthy ${leaky}` },
    );
    await m.tick(0);
    for (let i = 0; i < 3; i++) await m.tick(MIN);
    const all = JSON.stringify(m.emitted) + JSON.stringify([...m.state.values()]) + m.warns.join('\n');
    expect(m.changes().map((c) => c.to)).toEqual(['alert', 'unknown', 'ok']);
    expect(all).not.toContain('BODYTEXT');
    expect(all).not.toContain(secret);
    expect(all).not.toContain('hunter2');
    expect(all).not.toContain('example.com');
    await m.plugin.stop!();
  });

  it('withholds a detail that looks like a credential, naming only the kinds', () => {
    const secret = `ghp_${'A1b2C3d4E5'.repeat(4)}`;
    expect(screenDetail(`answered 200 ${secret}`)).toBe('detail withheld: it looked like a credential (github-token)');
    expect(screenDetail('answered 503, expected 200')).toBe('answered 503, expected 200');
  });

  it('stop() clears every timer, aborts the request in flight, and says nothing after', async () => {
    const m = await setup({ timeoutMs: 30_000 });
    m.f.push('hang');
    await m.tick(0);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    await m.plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
    expect(m.f.calls[0]!.init.signal!.aborted).toBe(true);
    await m.tick(60 * MIN);
    expect(m.f.calls).toHaveLength(1);
    expect(m.emitted).toEqual([]);
    await m.plugin.stop!(); // a second stop is harmless
  });

  it('keeps its last state across a restart, and starts fresh for a check whose config changed', async () => {
    const state = new Map<string, unknown>();
    const a = await setup({}, state);
    a.f.always({ status: 503 });
    await a.tick(0);
    expect(a.changes()).toHaveLength(1);
    await a.plugin.stop!();

    const b = await setup({}, state);
    b.f.always({ status: 503 });
    await b.tick(0);
    await b.tick(MIN);
    expect(b.changes()).toEqual([]);
    await b.plugin.stop!();

    const c = await setup({ url: 'https://example.org/health' }, state);
    c.f.always({ status: 503 });
    await c.tick(0);
    expect(c.changes()).toEqual([{ name: 'site', from: 'new', to: 'alert', detail: 'answered 503, expected 200' }]);
    expect(JSON.stringify([...state.values()])).not.toContain('example');
    await c.plugin.stop!();
  });

  it('drops the saved state of a check that left the config', async () => {
    const state = new Map<string, unknown>([['check:gone', { state: 'alert', fp: 'x', at: 1 }]]);
    const m = await setup({}, state);
    expect(state.has('check:gone')).toBe(false);
    await m.plugin.stop!();
  });

  it('a state write that fails is logged, and the change is still said only once', async () => {
    const m = await setup();
    m.broken.stateSet = true;
    m.f.always({ status: 503 });
    await m.tick(0);
    for (let i = 0; i < 3; i++) await m.tick(MIN);
    expect(m.changes()).toHaveLength(1);
    expect(m.warns.some((w) => w.startsWith('monitor: could not save the state of check "site"'))).toBe(true);
    await m.plugin.stop!();
  });

  it('runs every 15 minutes by default, sends no cookies and follows no redirects', async () => {
    const m = await setup({ everyMin: undefined });
    await m.tick(0);
    await m.tick(14 * MIN);
    expect(m.f.calls).toHaveLength(1);
    await m.tick(MIN);
    expect(m.f.calls).toHaveLength(2);
    expect(m.f.calls[0]!.init).toMatchObject({ redirect: 'manual', credentials: 'omit', cache: 'no-store' });
    await m.plugin.stop!();
  });
});
