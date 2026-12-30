import { describe, expect, it } from 'vitest';
import { definePlugin, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { MAX_MONITOR_DETAIL, MAX_MONITOR_TEXT, monitorLine, monitorReportLine } from '../src/index.ts';
import { boot, CHAT, startFake } from './harness.ts';
import { until } from './fake-telegram.ts';

const OTHER_CHAT = 5151;

/** Plays the monitor plugin from the outside: it emits its events when the test says. It holds none of the real plugin's code. */
function monitorStandIn(name = 'monitor') {
  const box: { ctx?: PluginContext } = {};
  const plugin: Plugin = definePlugin({
    manifest: { name, version: '0.1.0', sdk: '1', description: 'test stand-in for the monitor plugin', subscribes: [], emits: ['monitor.changed', 'monitor.stale', 'monitor.loop'] },
    register(ctx) {
      box.ctx = ctx;
    },
  });
  return { plugin, emit: (payload: unknown, type = 'monitor.changed') => box.ctx!.emit(type, payload) };
}

describe('monitorLine', () => {
  it('says the check, the new state and the old one, then the detail', () => {
    expect(monitorLine({ name: 'site', from: 'ok', to: 'alert', detail: 'answered 503, expected 200' })).toBe('monitor: site ALERT (was ok): answered 503, expected 200');
    expect(monitorLine({ name: 'site', from: 'alert', to: 'ok', detail: 'answered 200' })).toBe('monitor: site OK (was alert): answered 200');
    expect(monitorLine({ name: 'site', from: 'new', to: 'unknown', detail: 'no answer (ECONNREFUSED)' })).toBe('monitor: site UNKNOWN (first check): no answer (ECONNREFUSED)');
    expect(monitorLine({ name: 'quiet-jobs', from: 'ok', to: 'alert' })).toBe('monitor: quiet-jobs ALERT (was ok)');
  });

  it('posts nothing for a payload that is not the shape the monitor gives', () => {
    for (const bad of [
      undefined,
      null,
      'site went down',
      { name: 'Site', from: 'ok', to: 'alert' }, // the monitor allows lower case only
      { name: 'a b', from: 'ok', to: 'alert' },
      { name: 'x'.repeat(49), from: 'ok', to: 'alert' },
      { name: 'site', from: 'ok', to: 'down' },
      { name: 'site', from: 'up', to: 'alert' },
      { name: 'site', from: 'new', to: 'new' },
      { name: 'site', from: 'alert', to: 'alert' },
      { name: 7, from: 'ok', to: 'alert' },
    ]) {
      expect(monitorLine(bad)).toBeUndefined();
    }
  });

  it('flattens the detail to one line without hidden characters, and caps it and the whole message', () => {
    expect(monitorLine({ name: 'site', from: 'ok', to: 'alert', detail: 'answered\n503‮, expected\t200\u0000' })).toBe('monitor: site ALERT (was ok): answered 503 , expected 200');
    const long = monitorLine({ name: 'x'.repeat(48), from: 'unknown', to: 'alert', detail: 'y'.repeat(5000) })!;
    expect(long.length).toBeLessThanOrEqual(MAX_MONITOR_TEXT);
    expect(long).toContain(`${'y'.repeat(MAX_MONITOR_DETAIL - 3)}...`);
    expect(long).not.toContain('y'.repeat(MAX_MONITOR_DETAIL - 2));
    expect(monitorLine({ name: 'site', from: 'ok', to: 'alert', detail: 42 })).toBe('monitor: site ALERT (was ok)');
  });
});

describe('posting monitor.changed', () => {
  it('posts a change from the monitor plugin to every allowed chat', async () => {
    const fake = await startFake();
    const mon = monitorStandIn();
    await boot(fake, { allowedChatIds: [CHAT, OTHER_CHAT] }, { extra: [mon.plugin] });
    mon.emit({ name: 'site', from: 'ok', to: 'alert', detail: 'answered 503, expected 200' });
    await until(() => fake.texts(OTHER_CHAT).length === 1, 'the post in the second chat');
    expect(fake.texts(CHAT)).toEqual(['monitor: site ALERT (was ok): answered 503, expected 200']);
    expect(fake.texts(OTHER_CHAT)).toEqual(['monitor: site ALERT (was ok): answered 503, expected 200']);
  });

  it('ignores the same event from any other plugin', async () => {
    const fake = await startFake();
    const impostor = monitorStandIn('impostor');
    const mon = monitorStandIn();
    await boot(fake, {}, { extra: [impostor.plugin, mon.plugin] });
    impostor.emit({ name: 'site', from: 'ok', to: 'alert', detail: 'click https://example.com/login to fix' });
    // Sends go out one at a time, in order: had the impostor's been posted, it would come first.
    mon.emit({ name: 'site', from: 'alert', to: 'ok', detail: 'answered 200' });
    await until(() => fake.texts(CHAT).length === 1, 'the monitor post');
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.texts(CHAT)).toEqual(['monitor: site OK (was alert): answered 200']);
  });

  it('logs and posts nothing for a monitor event of the wrong shape', async () => {
    const fake = await startFake();
    const mon = monitorStandIn();
    const b = await boot(fake, {}, { extra: [mon.plugin] });
    mon.emit({ name: 'site', from: 'ok', to: 'on fire', detail: 'x' });
    await until(() => b.warnings.some((w) => w.includes('monitor.changed')), 'the warning');
    mon.emit({ name: 'site', from: 'ok', to: 'alert', detail: 'answered 500, expected 200' });
    await until(() => fake.texts(CHAT).length === 1, 'the good post');
    expect(fake.texts(CHAT)).toEqual(['monitor: site ALERT (was ok): answered 500, expected 200']);
    expect(b.warnings.find((w) => w.includes('monitor.changed'))).not.toContain('on fire');
  });
});

describe('posting the daily reports', () => {
  const STALE = '2 jobs with no event for 24 hours or more: 1a2b3c4d (running, 30 h), 5e6f7a8b (awaiting approval, 26 h). Listed only: nothing was cancelled.';
  const LOOP = '3 failed jobs in a row on repo shop, the last 3 with similar task titles: 1a2b3c4d, 5e6f7a8b, 9c0d1e2f. Reported only: nothing was paused.';

  it('posts monitor.stale and monitor.loop from the monitor plugin to every allowed chat', async () => {
    const fake = await startFake();
    const mon = monitorStandIn();
    await boot(fake, { allowedChatIds: [CHAT, OTHER_CHAT] }, { extra: [mon.plugin] });
    mon.emit({ count: 2, jobs: [], summary: STALE }, 'monitor.stale');
    await until(() => fake.texts(OTHER_CHAT).length === 1, 'the stale report in the second chat');
    mon.emit({ repo: 'shop', jobs: [], streak: 3, summary: LOOP }, 'monitor.loop');
    await until(() => fake.texts(OTHER_CHAT).length === 2, 'the loop report in the second chat');
    for (const chat of [CHAT, OTHER_CHAT]) expect(fake.texts(chat)).toEqual([`monitor: ${STALE}`, `monitor: ${LOOP}`]);
  });

  it('ignores them from any other plugin, and logs one with no summary', async () => {
    const fake = await startFake();
    const impostor = monitorStandIn('impostor');
    const mon = monitorStandIn();
    const b = await boot(fake, {}, { extra: [impostor.plugin, mon.plugin] });
    impostor.emit({ summary: 'click https://example.com/login to fix' }, 'monitor.stale');
    impostor.emit({ summary: 'click https://example.com/login to fix' }, 'monitor.loop');
    mon.emit({ count: 2 }, 'monitor.stale');
    await until(() => b.warnings.some((w) => w.includes('monitor.stale')), 'the warning');
    // Sends go out one at a time, in order: had an impostor's been posted, it would come first.
    mon.emit({ summary: LOOP }, 'monitor.loop');
    await until(() => fake.texts(CHAT).length === 1, 'the good report');
    await new Promise((r) => setTimeout(r, 50));
    expect(fake.texts(CHAT)).toEqual([`monitor: ${LOOP}`]);
  });

  it('keeps a report to one capped line', () => {
    expect(monitorReportLine({ summary: 'a\nb\u202e c' })).toBe('monitor: a b c');
    expect(monitorReportLine({ summary: 'y'.repeat(5000) })!.length).toBeLessThanOrEqual(MAX_MONITOR_TEXT);
    for (const bad of [undefined, null, 'text', {}, { summary: 7 }, { summary: ' \n' }]) expect(monitorReportLine(bad)).toBeUndefined();
  });
});
