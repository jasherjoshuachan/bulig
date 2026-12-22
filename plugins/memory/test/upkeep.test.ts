import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Plugin } from '@bulig/plugin-sdk';
import { createMemoryPlugin, DAILY_FIRST_MS, DROP_AFTER_DAYS, MIN_SCORE, newRecord, recordKey, shouldDrop, type MemoryRecord, type MemoryType } from '../src/index.ts';
import { fakeCtx } from './fake.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-01T00:00:00Z');

beforeEach(() => void vi.useFakeTimers({ now: T0 }));
afterEach(() => void vi.useRealTimers());

/** A record created `ageMs` before T0, last used `usedMs` before T0. */
function rec(id: string, o: { ageMs: number; usedMs?: number; source?: 'lesson' | 'person'; type?: MemoryType; confidence?: number; scope?: string }): MemoryRecord {
  const r = newRecord({ id, type: o.type ?? 'fact', scope: o.scope ?? 'repo:shop', text: `note ${id}`, source: o.source ?? 'lesson' }, new Date(T0 - o.ageMs));
  return { ...r, lastUsedAt: new Date(T0 - (o.usedMs ?? o.ageMs)).toISOString(), ...(o.confidence !== undefined && { confidence: o.confidence }) };
}
const seed = (state: Map<string, unknown>, ...records: MemoryRecord[]) => {
  for (const r of records) state.set(recordKey(r.scope, r.id), r);
};
const ids = (state: Map<string, unknown>) => [...state.keys()].filter((k) => k.startsWith('mem:')).sort();

async function setup(o: { state?: Map<string, unknown>; config?: Record<string, unknown>; grants?: string[]; plugin?: Plugin } = {}) {
  const plugin = o.plugin ?? createMemoryPlugin();
  const k = await fakeCtx(plugin, { ...(o.config && { config: o.config }), ...(o.grants && { grants: o.grants }), ...(o.state && { state: o.state }) });
  return { ...k, plugin, tick: (ms: number) => vi.advanceTimersByTimeAsync(ms) };
}

describe('which records upkeep drops', () => {
  const OLD = (DROP_AFTER_DAYS + 10) * DAY;
  it('drops a faded record that is not a person\'s and is older than 90 days', () => {
    expect(shouldDrop(rec('a1', { ageMs: OLD }), T0)).toBe(true);
  });

  it('never drops a person\'s record, however old or doubted', () => {
    expect(shouldDrop(rec('a2', { ageMs: 10 * OLD, source: 'person', confidence: 0 }), T0)).toBe(false);
  });

  it('keeps a faded record of exactly 90 days, and drops it one ms later', () => {
    const r = rec('a3', { ageMs: DROP_AFTER_DAYS * DAY, confidence: 0 });
    expect(shouldDrop(r, T0)).toBe(false);
    expect(shouldDrop(r, T0 + 1)).toBe(true);
  });

  it('keeps an old record that has not faded: used lately, or important and trusted enough to be recalled still', () => {
    expect(shouldDrop(rec('a4', { ageMs: OLD, usedMs: DAY }), T0)).toBe(false);
    // A correction at full confidence, last used 100 days ago: standing 0.099, above MIN_SCORE, so a close match still recalls it.
    expect(shouldDrop(rec('a5', { ageMs: 100 * DAY, type: 'correction', confidence: 1 }), T0)).toBe(false);
  });

  it(`counts a standing of exactly MIN_SCORE (${MIN_SCORE}) as not faded`, () => {
    // A fact (0.5) at confidence 0.1, used just now: standing 0.05.
    expect(shouldDrop(rec('a6', { ageMs: 200 * DAY, usedMs: 0, confidence: 0.1 }), T0)).toBe(false);
  });
});

describe('daily upkeep', () => {
  it('drops only the faded old records, leaves what it cannot read, and reports counts only', async () => {
    const state = new Map<string, unknown>();
    seed(
      state,
      rec('b1', { ageMs: 120 * DAY }), // faded and old: dropped
      rec('b2', { ageMs: 400 * DAY, source: 'person', scope: 'global', confidence: 0 }), // a person's: kept
      rec('b3', { ageMs: 30 * DAY, confidence: 0 }), // faded but young: kept
      rec('b4', { ageMs: 120 * DAY, usedMs: 2 * DAY }), // old but used lately: kept
    );
    state.set('mem:global:zz', { id: 'zz', text: 'not a record' });
    const m = await setup({ state });
    await m.tick(DAILY_FIRST_MS - 1);
    expect(m.of('memory.upkeep')).toEqual([]);
    await m.tick(1);
    expect(m.of('memory.upkeep').map((e) => e.payload)).toEqual([{ records: 4, dropped: 1, kept: 3, person: 1, unreadable: 1, scopes: 0 }]);
    expect(ids(state)).toEqual(['mem:global:b2', 'mem:global:zz', 'mem:repo:shop:b3', 'mem:repo:shop:b4']);
    await m.plugin.stop!();
  });

  it('writes every scope\'s readable file again, including one it emptied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bulig-memory-upkeep-'));
    try {
      const state = new Map<string, unknown>();
      seed(state, rec('c1', { ageMs: 120 * DAY }), rec('c2', { ageMs: 120 * DAY, source: 'person', scope: 'global' }));
      writeFileSync(join(dir, 'repo-shop.md'), 'old view, before upkeep');
      const m = await setup({ state, config: { exportDir: dir } });
      await m.tick(DAILY_FIRST_MS);
      await vi.waitFor(() => expect(m.of('memory.upkeep')).toHaveLength(1));
      expect(m.of('memory.upkeep')[0]!.payload).toEqual({ records: 2, dropped: 1, kept: 1, person: 1, unreadable: 0, scopes: 2 });
      const shop = readFileSync(join(dir, 'repo-shop.md'), 'utf8');
      expect(shop).toContain('No records.');
      expect(shop).not.toContain('note c1');
      expect(readFileSync(join(dir, 'global.md'), 'utf8')).toContain('note c2');
      await m.plugin.stop!();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops nothing without memory.write, and says so in the log', async () => {
    const state = new Map<string, unknown>();
    seed(state, rec('d1', { ageMs: 120 * DAY }));
    const m = await setup({ state, grants: ['fs.export'] });
    await m.tick(DAILY_FIRST_MS);
    expect(m.of('memory.upkeep').map((e) => e.payload)).toEqual([{ records: 1, dropped: 0, kept: 1, person: 0, unreadable: 0, scopes: 0 }]);
    expect(ids(state)).toEqual(['mem:repo:shop:d1']);
    expect(m.warns.join('\n')).toMatch(/upkeep drops nothing today/);
    await m.plugin.stop!();
  });

  it('runs once a day, and not at all when upkeep is false', async () => {
    const m = await setup();
    await m.tick(DAILY_FIRST_MS);
    await m.tick(DAY - 1);
    expect(m.of('memory.upkeep')).toHaveLength(1);
    await m.tick(1);
    expect(m.of('memory.upkeep')).toHaveLength(2);
    await m.plugin.stop!();

    const off = await setup({ config: { upkeep: false } });
    expect(vi.getTimerCount()).toBe(0);
    await off.tick(2 * DAY);
    expect(off.of('memory.upkeep')).toEqual([]);
    await off.plugin.stop!();
  });
});

describe('the daily timer', () => {
  it('stop() clears it, and nothing runs after', async () => {
    const m = await setup();
    expect(vi.getTimerCount()).toBe(1);
    await m.plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
    await m.tick(2 * DAY);
    expect(m.of('memory.upkeep')).toEqual([]);
  });

  it('a restart does not run the day again, and a register() without stop() leaves one timer, not two', async () => {
    const state = new Map<string, unknown>();
    const plugin = createMemoryPlugin();
    const a = await setup({ state, plugin });
    await a.tick(DAILY_FIRST_MS);
    expect(a.of('memory.upkeep')).toHaveLength(1);
    await plugin.stop!();
    await vi.advanceTimersByTimeAsync(2 * HOUR);

    await setup({ state, plugin });
    const b = await setup({ state, plugin });
    expect(vi.getTimerCount()).toBe(1);
    await b.tick(DAY - 2 * HOUR - DAILY_FIRST_MS);
    expect(b.of('memory.upkeep')).toEqual([]); // the day already ran before the restart
    await b.tick(DAILY_FIRST_MS); // a day after the first run
    expect(b.of('memory.upkeep')).toHaveLength(1);
    await plugin.stop!();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a run stopped part way never reports, even when the plugin is started again before it ends', async () => {
    const plugin = createMemoryPlugin();
    const a = await setup({ plugin });
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const list = a.ctx.state.list;
    a.ctx.state.list = async (prefix) => {
      await gate;
      return list(prefix);
    };
    await a.tick(DAILY_FIRST_MS); // the first registration's run starts and waits on the store
    await plugin.stop!();
    const b = await setup({ plugin, config: { upkeep: false } }); // started again while that run still waits
    release();
    await a.tick(0);
    expect(a.of('memory.upkeep')).toEqual([]);
    await b.plugin.stop!();
  });

  it('never starts a run while one is still going: the next look is set only when the run ends', async () => {
    const m = await setup();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const list = m.ctx.state.list;
    m.ctx.state.list = async (prefix) => {
      await gate;
      return list(prefix);
    };
    await m.tick(DAILY_FIRST_MS); // the run starts and waits on the store
    expect(vi.getTimerCount()).toBe(0);
    await m.tick(3 * DAY);
    expect(m.of('memory.upkeep')).toEqual([]);
    release();
    await m.tick(0);
    expect(m.of('memory.upkeep')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await m.plugin.stop!();
  });
});
