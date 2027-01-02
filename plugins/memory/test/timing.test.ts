import { describe, expect, it } from 'vitest';
import { formsThatWorked } from '../src/forms.ts';
import { isCheckCommand, noteRuns } from '../src/lessons.ts';
import { createMemoryPlugin, MAX_PER_SCOPE, MAX_REPO_CHARS, aliasOf, cutWhole, flatten, screenRepo, newRecord, queryOf, rank, recordKey, screenRecord, tokenize, type MemoryRecord } from '../src/index.ts';
import { fakeCtx } from './fake.ts';

/**
 * Everything that runs on every write or every recall must stay linear in its input (the secret-scan review of #136 found a rule
 * that took 242 s on 1 MB). Each shape below is repeated to 1 MB and fed to each step. Where a step's own cap is a parameter or a
 * caller's job, the test takes it off, so a quadratic step fails here even if the cap would hide it today:
 * - uncapped: tokenize (maxChars set to 1 MB), flatten, cutWhole (max set to 1 MB, last word dropped), screenRecord (text and command
 *   past MAX_TEXT and MAX_DATA), findSecrets on a repo path of MAX_REPO_CHARS (the most screenRepo reads);
 * - capped inside the step, so the cap is what is timed: isCheckCommand (reads 300 characters), aliasOf (over MAX_REPO_CHARS it
 *   names nothing), noteRuns (reads 1,000 characters of each record, and screens those whole), rank and the plugin's recall (read
 *   1,000 characters of the title), the plugin's add (refuses a note over 2,000 characters before any work).
 * formsThatWorked skips a line at the worker's own cap, so it is timed on 300 lines just under it.
 * Each step takes a few ms on a laptop; the budget is about ten times the slowest, and the best of three runs is taken so a busy CI
 * machine does not flake it, while a quadratic step (seconds at 100 KB) still fails at once.
 */
const MB = 1_000_000;
const BUDGET_MS = 200;
const SHAPES = ['a.', 'ab-', 'a ', 'aaaa', 'sk-', 'eyJ.', 'password=', 'Bearer ', 'token ', 'a://b:', 'pnpm test ', '\u200b', ' \t\n', 'é', '\u{1F600}', 'x'];
const big = (shape: string) => shape.repeat(Math.ceil(MB / shape.length)).slice(0, MB);
/** CPU time (user + system) this process has used, in ms. Other work taking the cores does not add to it, as it does to the wall clock. */
const cpuNow = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const bestOf3 = async (f: () => unknown) => {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = cpuNow();
    await f();
    best = Math.min(best, cpuNow() - t);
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

  it('flatten, and cutWhole with no cap and with the command cap', async () => {
    await under('flatten', (t) => flatten(t));
    await under('cutWhole, uncapped', (t) => cutWhole(t, MB - 1, true));
    await under('cutWhole, 200', (t) => cutWhole(t, 200));
  });

  it('screening a record whose text and command are 1 MB (past every cap)', async () => {
    await under('screenRecord', (t) => screenRecord({ text: t, scope: 'global', data: { command: t } }));
  });

  it('the check-command match, the alias of a 1 MB path, and the screen of the longest repo path read', async () => {
    await under('isCheckCommand', (t) => isCheckCommand(t));
    await under('aliasOf', (t) => aliasOf(`/x/${t}`));
    await under('screenRepo, 4096', (t) => screenRepo(t.slice(0, MAX_REPO_CHARS)));
  });

  it('noting 300 run records of 1 MB each', async () => {
    await under('noteRuns x300', (t) => {
      const ev = Array.from({ length: 300 }, (_, i) => ({ kind: 'run', target: t, ok: i % 2 === 1 }));
      noteRuns({ runs: [] }, 'build', ev);
    });
  });

  it('the forms of 300 commands at the longest length read, and a 1 MB one', async () => {
    const shapes = ['pnpm i > a 2>&1 && ', 'a > b ', '"$', "'", '\\a', '2>&1', 'a=$', '> '];
    const slow: string[] = [];
    for (const shape of [...SHAPES, ...shapes]) {
      const records = [big(shape), ...Array.from({ length: 300 }, () => big(shape).slice(0, 299))].map((target, i) => ({ kind: 'run', tool: 'Bash', target, ok: i % 2 === 1 }));
      const ms = await bestOf3(() => formsThatWorked(records));
      if (ms >= BUDGET_MS) slow.push(`${JSON.stringify(shape)}: ${ms.toFixed(0)} ms`);
    }
    expect(slow).toEqual([]);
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
