import { describe, expect, it } from 'vitest';
import { createMemoryPlugin, MAX_REPO_CHARS, type MemoryRecord } from '../src/index.ts';
import { ended, fakeCtx } from './fake.ts';

const J = 'job-1';
const REPO = '/srv/work/shop';
const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(3)}`;
const DAY = 86_400_000;

describe('shadow recalls (ADR 0016 step 4)', () => {
  it('a shadow recall is answered in full and changes no counter: uses, lastUsedAt, confidence and wins stay, whatever the job does', async () => {
    for (const to of ['done', 'failed'] as const) {
      let clock = Date.parse('2026-12-01T00:00:00.000Z');
      const k = await fakeCtx(createMemoryPlugin({ now: () => clock }));
      await k.deliver('memory.add.requested', { text: 'Footer links open in a new tab.', repo: REPO }, undefined, 'channel-telegram');
      const [[, before]] = k.records() as [[string, MemoryRecord]];
      clock += DAY;
      k.seedJob(J, REPO);
      await k.deliver('memory.recall.requested', { repo: REPO, task: 'footer', ref: 'recall-1', shadow: true }, J, 'pipeline-dev');
      expect(k.of('memory.recalled')[0]!.payload).toMatchObject({ requestedBy: 'pipeline-dev', ref: 'recall-1', items: [expect.objectContaining({ text: 'Footer links open in a new tab.' })] });
      expect(k.state.has(`recall:${J}`)).toBe(false);
      await k.deliver('job.status', ended(to), J);
      const [[, after]] = k.records() as [[string, MemoryRecord]];
      expect(after).toEqual(before);
    }
  });

  it('the same recall without shadow (or with shadow not exactly true) counts as before', async () => {
    for (const shadow of [undefined, false, 'true', 1]) {
      const k = await fakeCtx(createMemoryPlugin());
      await k.deliver('memory.add.requested', { text: 'Footer links open in a new tab.', repo: REPO }, undefined, 'channel-telegram');
      k.seedJob(J, REPO);
      await k.deliver('memory.recall.requested', { repo: REPO, task: 'footer', ...(shadow !== undefined && { shadow }) }, J, 'pipeline-dev');
      await k.deliver('job.status', ended('done'), J);
      const [[, v]] = k.records() as [[string, MemoryRecord]];
      expect({ shadow, uses: v.uses, confidence: v.confidence, wins: v.wins }).toEqual({ shadow, uses: 1, confidence: 0.6, wins: 1 });
    }
  });

  it('says who asked, as the kernel stamped it, so a caller can tell its own answer from another plugin\'s', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    await k.deliver('memory.recall.requested', { repo: REPO, task: 'x', ref: 'recall-1' }, J, 'pipeline-helper');
    expect(k.of('memory.recalled')[0]!.payload).toEqual({ items: [], requestedBy: 'pipeline-helper', ref: 'recall-1' });
  });
});

describe('fixes from the #137 reviews', () => {
  it('a ref that looks like a credential is never echoed, on a recall, an add or a refusal', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    await k.deliver('memory.recall.requested', { repo: REPO, task: 'x', ref: TOKEN }, J, 'pipeline-dev');
    await k.deliver('memory.add.requested', { text: 'A fine note.', ref: TOKEN }, undefined, 'channel-telegram');
    await k.deliver('memory.add.requested', { text: '', ref: TOKEN }, undefined, 'channel-telegram');
    await k.deliver('memory.add.requested', { text: 'A fine note.', ref: 'tg-1' }, undefined, 'channel-telegram');
    expect(k.emitted).toHaveLength(4);
    expect(JSON.stringify(k.emitted)).not.toContain(TOKEN);
    expect(k.emitted.map((e) => e.payload.ref)).toEqual([undefined, undefined, undefined, 'tg-1']);
  });

  it('a person\'s note whose repo path is over 4,096 characters is refused, not filed as "unnamed"', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    await k.deliver('memory.add.requested', { text: 'A note.', repo: `/x/${'a'.repeat(MAX_REPO_CHARS)}`, ref: 'tg-2' }, undefined, 'channel-telegram');
    expect(k.of('memory.refused').map((e) => e.payload)).toEqual([{ reason: 'too-long', ref: 'tg-2' }]);
    expect(k.records()).toEqual([]);
    // At the limit it is still read and named.
    await k.deliver('memory.add.requested', { text: 'A note.', repo: `/x/${'a'.repeat(MAX_REPO_CHARS - 3)}` }, undefined, 'channel-telegram');
    expect(k.records().map(([key]) => key)[0]).toMatch(/^mem:repo:a{64}:/);
  });

  it('a 1 MB ref costs nothing: it is refused by its shape before the credential screen runs', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    for (const shape of ['a', 'ghp_', '-', '\u{1F600}']) {
      const ref = shape.repeat(Math.ceil(1_000_000 / shape.length));
      const t = performance.now();
      await k.deliver('memory.recall.requested', { repo: REPO, task: 'x', ref }, J, 'pipeline-dev');
      expect(performance.now() - t).toBeLessThan(200);
    }
    expect(k.of('memory.recalled').every((e) => e.payload.ref === undefined)).toBe(true);
  });
});
