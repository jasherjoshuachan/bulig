import type { Stage } from '@bulig/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { createMemoryPlugin, reviewNote, shouldDrop, type MemoryRecord } from '../src/index.ts';
import { ended, fakeCtx } from './fake.ts';

/** ADR 0016, 3 Jan 2027: memory asks a person why they said no, and offers the reviewer's words. Neither stores anything by itself. */
const J = 'job-1';
const REPO = '/srv/work/shop';
const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(3)}`;
const review = (result: unknown, status: Stage['status'] = 'failed') => ({ name: 'review', status, output: { verdict: status === 'failed' ? 'FAIL' : 'PASS', result: typeof result === 'string' && !result.includes('VERDICT') ? `${result}\n\nVERDICT: ${status === 'failed' ? 'FAIL' : 'PASS'}` : result } });
const SAID = 'The AI reviewer sent the work back: The link is wrong.';

describe('asking why a person said no', () => {
  it('asks for a deny from a channel, naming the stage, and not for one from elsewhere or that names none', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    k.seedJob(J, REPO);
    await k.deliver('approval.denied', { jobId: J, kind: 'merge', stageId: 's1' }, J, 'channel-telegram');
    await k.deliver('approval.denied', { jobId: J, kind: 'merge', stageId: 's1' }, J, 'some-plugin');
    await k.deliver('approval.denied', { jobId: J }, J, 'channel-cli');
    await k.deliver('approval.denied', { stageId: 's1' }, 'no-such-job', 'channel-telegram');
    expect(k.of('memory.reason.requested')).toEqual([{ type: 'memory.reason.requested', payload: { stageId: 's1' }, jobId: J }]);
    expect(k.records()).toEqual([]);
  });

  it('asks nothing when it could not keep the answer', async () => {
    const k = await fakeCtx(createMemoryPlugin(), { grants: [] });
    k.seedJob(J, REPO, [review('PLAIN: The link is wrong.')]);
    k.seedJob('job-2', `/srv/${TOKEN}`, [review('PLAIN: The link is wrong.')]);
    await k.deliver('approval.denied', { stageId: 's1' }, J, 'channel-telegram');
    await k.deliver('job.status', ended('failed'), J);
    k.grants.add('memory.write');
    await k.deliver('approval.denied', { stageId: 's1' }, 'job-2', 'channel-telegram');
    await k.deliver('job.status', ended('failed'), 'job-2');
    expect([...k.of('memory.reason.requested'), ...k.of('memory.keep.requested')]).toEqual([]);
  });
});

describe('offering what the reviewer sent back', () => {
  it('reads the plain line of the last review that failed and wrote one', () => {
    const st = (s: ReturnType<typeof review>) => ({ id: 'x', jobId: J, attempt: 1, startedAt: '', endedAt: '', ...s }) as Stage;
    const note = (...list: ReturnType<typeof review>[]) => reviewNote(list.map(st));
    expect(note(review('PLAIN: First.'), review('Long words.\nPLAIN: The link is wrong.\n\nVERDICT: FAIL'), review('PLAIN: All good.', 'passed'))).toBe(SAID);
    expect(note(review('PLAIN: The link is wrong.'), review('no such line'), review(undefined), review(7))).toBe(SAID);
    // No usable verdict: the pipeline counts it as a fail, but the reviewer never said no.
    const unsure = { ...review(''), output: { verdict: 'FAIL', result: 'PLAIN: The change is correct and safe to merge.' } };
    expect(note(unsure)).toBeUndefined();
    expect(note(review('PLAIN: The link is wrong.'), unsure)).toBe(SAID);
    expect(note(review('PLAIN: All good.', 'passed'), { ...review('PLAIN: Broken.'), name: 'test' })).toBeUndefined();
  });

  it('is sent once, when the job ends, and stores nothing', async () => {
    for (const to of ['done', 'failed', 'cancelled'] as const) {
      const k = await fakeCtx(createMemoryPlugin());
      k.seedJob(J, REPO, [review('PLAIN: The link is wrong.'), { name: 'build' }]);
      await k.deliver('stage.completed', { stage: 'review', result: 'PLAIN: The link is wrong.' }, J, 'worker-claude-code');
      expect(k.of('memory.keep.requested')).toEqual([]);
      await k.deliver('job.status', ended(to), J);
      expect(k.of('memory.keep.requested').map((e) => [e.payload, e.jobId]), to).toEqual([[{ text: SAID }, J]]);
      expect(JSON.stringify([...k.state.entries()])).not.toContain('The link is wrong');
    }
  });

  it('a credential in it is not offered, and only its kind is said', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    k.seedJob(J, REPO, [review(`PLAIN: It prints ${TOKEN} now.`)]);
    await k.deliver('job.status', ended('failed'), J);
    expect(k.of('memory.keep.requested')).toEqual([]);
    expect(k.of('memory.refused').map((e) => e.payload)).toEqual([{ reason: 'credential', kinds: expect.arrayContaining(['github-token']) }]);
    expect(JSON.stringify([k.emitted, k.warns])).not.toContain(TOKEN);
  });

  it('kept, it is one record marked as the review, answered both times, that fades as a lesson does', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    const keep = (ref: string) => k.deliver('memory.add.requested', { text: SAID, type: 'fact', repo: REPO, from: 'review', ref }, J, 'channel-telegram');
    await keep('a');
    await keep('b');
    expect(k.records()).toHaveLength(1);
    const rec = k.records()[0]?.[1] as MemoryRecord | undefined;
    expect(rec).toMatchObject({ scope: 'repo:shop', type: 'fact', source: 'review', text: SAID });
    expect(k.of('memory.added').map((e) => e.payload)).toEqual(['a', 'b'].map((ref) => ({ id: rec!.id, scope: 'repo:shop', type: 'fact', source: 'review', ref })));
    expect(shouldDrop(rec!, Date.parse(rec!.createdAt) + 200 * 86_400_000)).toBe(true);
  });

  it('only a channel may send it back, and under no other name', async () => {
    const k = await fakeCtx(createMemoryPlugin());
    await k.deliver('memory.add.requested', { text: SAID, from: 'review' }, J, 'pipeline-dev');
    await k.deliver('memory.add.requested', { text: SAID, from: 'person' }, J, 'channel-telegram');
    expect(k.of('memory.refused').map((e) => e.payload.reason)).toEqual(['not-a-channel', 'invalid']);
    expect(k.records()).toEqual([]);
  });
});
