import { describe, expect, it } from 'vitest';
import { isCheckCommand, noteRuns } from '../src/lessons.ts';
import { createMemoryPlugin, MAX_PER_SCOPE, aliasOf, flatten, newRecord, queryOf, rank, recordKey, screenRecord, tokenize, type MemoryRecord } from '../src/index.ts';
import { fakeCtx } from './fake.ts';

/**
 * Everything that runs on every write or every recall must stay linear in its input (the secret-scan review of #136 found a rule
 * that took 242 s on 1 MB). Each shape below is repeated to 1 MB and fed to each step, with its length cap taken off where it has
 * one, so a quadratic step fails here even if the cap would hide it today. Each step takes a few ms on a laptop; the budget is
 * about ten times the slowest, and the best of three runs is taken so a busy CI machine does not flake it, while a quadratic step
 * (seconds at 100 KB) still fails at once.
 */
const MB = 1_000_000;
const BUDGET_MS = 200;
const SHAPES = ['a.', 'ab-', 'a ', 'aaaa', 'sk-', 'eyJ.', 'password=', 'Bearer ', 'token ', 'a://b:', 'pnpm test ', '\u200b', ' \t\n', 'é', '\u{1F600}', 'x'];
const big = (shape: string) => shape.repeat(Math.ceil(MB / shape.length)).slice(0, MB);
const bestOf3 = async (f: () => unknown) => {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    await f();
    best = Math.min(best, performance.now() - t);
  }
  return best;
};
const timings: Record<string, number> = {};

async function under(step: string, f: (text: string) => unknown): Promise<void> {
  const slow: string[] = [];
  let worst = 0;
  for (const shape of SHAPES) {
    const text = big(shape);
    const ms = await bestOf3(() => f(text));
    worst = Math.max(worst, ms);
    if (ms >= BUDGET_MS) slow.push(`${JSON.stringify(shape)}: ${ms.toFixed(0)} ms`);
  }
  timings[step] = Math.round(worst * 10) / 10;
  expect(slow, step).toEqual([]);
}

describe(`hostile input: 1 MB of each shape finishes each step in under ${BUDGET_MS} ms`, () => {
  it('tokenize with no cap, and with its default cap', async () => {
    await under('tokenize, uncapped', (t) => tokenize(t, MB));
    await under('tokenize, capped', (t) => tokenize(t));
  });

  it('flatten', async () => {
    await under('flatten', (t) => flatten(t));
  });

  it('screening a record whose text and command are 1 MB (past every cap)', async () => {
    await under('screenRecord', (t) => screenRecord({ text: t, scope: 'global', data: { command: t } }));
  });

  it('the check-command match and the alias of a 1 MB path', async () => {
    await under('isCheckCommand', (t) => isCheckCommand(t));
    await under('aliasOf', (t) => aliasOf(`/x/${t}`));
  });

  it('noting 300 run records of 1 MB each', async () => {
    await under('noteRuns x300', (t) => {
      const ev = Array.from({ length: 300 }, (_, i) => ({ kind: 'run', target: t, ok: i % 2 === 1 }));
      noteRuns({ runs: [] }, 'build', ev);
    });
  });

  it('ranking a full scope against a 1 MB task title', async () => {
    const at = new Date();
    const pool: MemoryRecord[] = Array.from({ length: MAX_PER_SCOPE }, (_, i) =>
      newRecord({ id: i.toString(16), type: 'fact', scope: 'repo:shop', text: `${'word '.repeat(98)}w${i}`.slice(0, 500), source: 'lesson' }, at),
    );
    await under('rank 500 records', (t) => rank(pool, queryOf(t, 'shop'), Date.now(), 20));
  });

  it('the plugin: a 1 MB note through a channel, and a recall of a full scope with a 1 MB task', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    const at = new Date();
    for (let i = 0; i < MAX_PER_SCOPE; i++) {
      const r = newRecord({ id: i.toString(16), type: 'fact', scope: 'repo:shop', text: `${'word '.repeat(98)}w${i}`.slice(0, 500), source: 'lesson' }, at);
      k.state.set(recordKey(r.scope, r.id), r);
    }
    await under('plugin add 1 MB note', (t) => k.deliver('memory.add.requested', { text: t }, undefined, 'channel-telegram'));
    await under('plugin recall, 500 records', (t) => k.deliver('memory.recall.requested', { repo: '/srv/shop', task: t, limit: 20 }, 'j', 'pipeline-dev'));
    expect(k.of('memory.refused').every((e) => e.payload.reason === 'too-long')).toBe(true);
    console.info(`memory timing, worst shape per step (ms): ${JSON.stringify(timings)}`);
  });
});
