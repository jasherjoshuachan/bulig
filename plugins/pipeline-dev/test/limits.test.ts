import { describe, expect, it } from 'vitest';
import { LIMITS_RULE, renderPrompt, templateOf } from '../src/prompts.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, type Sent, settle } from './harness.ts';

const MARK = 'one kind of fault no longer fails it';
const FAULT = 'A fault.\nVERDICT: FAIL';
const FACT = 'Read KNOWN LIMITS in the review';

/** A job whose review fails `fails` times and then passes, run up to the merge card. */
async function run(limitsFromBuild: number | undefined, fails: number) {
  const worker: Sent[] = [];
  const human = fakeHuman();
  const github: { type: string; payload: unknown }[] = [];
  let reviews = 0;
  const review = () => (reviews++ < fails ? FAULT : 'KNOWN LIMITS\n- one\nVERDICT: PASS');
  const k = boot(newDb(), [fakeWorker({ test: 'ok\nVERDICT: PASS', review }, worker), fakeGithub(github), human.plugin], { maxBuildAttempts: 4, ...(limitsFromBuild !== undefined && { limitsFromBuild }) });
  await k.start();
  const job = await k.jobs.create({ repo: '/repo', title: 'Fix a', body: '' });
  await settle(k);
  human.grant(job.id, 'plan');
  await settle(k);
  const pr = github.find((g) => g.type === 'pr.requested')!.payload as { body: string };
  return { prompts: worker.filter((s) => s.stage === 'review').map((s) => s.prompt), card: human.requests.at(-1)!.payload as { kind: string; summary: string; facts: string[] }, body: pr.body };
}

describe('rare, harmless faults are listed after a rebuild (ADR 0025)', () => {
  it('the first review is strict, and later ones carry the exception', async () => {
    const r = await run(2, 2);
    expect(r.prompts.map((p) => p.includes(MARK))).toEqual([false, true, true]);
    expect(r.card.kind).toBe('merge');
    expect(r.card.facts.join('\n')).toContain(FACT);
    expect(r.card.summary).toContain('KNOWN LIMITS');
    expect(r.body).toContain(FACT);
    expect(r.body).toContain('KNOWN LIMITS\n- one');
  });

  it('a change that passes its first review says nothing about it', async () => {
    const r = await run(2, 0);
    expect(r.prompts.map((p) => p.includes(MARK))).toEqual([false]);
    expect(r.card.kind).toBe('merge');
    expect(r.card.facts.join('\n')).not.toContain(FACT);
    expect(r.body).not.toContain(FACT);
  });

  it('is off unless it is set', async () => {
    for (const off of [undefined, 0]) {
      const r = await run(off, 2);
      expect(r.prompts.map((p) => p.includes(MARK))).toEqual([false, false, false]);
      expect(r.card.facts.join('\n')).not.toContain(FACT);
    }
  });

  it('a FAIL under the exception still sends the work back', async () => {
    const r = await run(1, 1);
    expect(r.prompts.map((p) => p.includes(MARK))).toEqual([true, true]);
  });

  it('the wording keeps every kind of harm a FAIL, and only the review prompt has the slot', () => {
    for (const harm of ['secret or private data left readable', 'data lost or changed', 'safety or permission check', 'When you are not sure that a fault is both, FAIL']) expect(LIMITS_RULE).toContain(harm);
    expect(renderPrompt('review', { title: 'T', limits: LIMITS_RULE })).toContain(MARK);
    for (const name of ['plan', 'critique', 'build', 'test', 'docs']) expect(templateOf(name), name).not.toContain('{{limits}}');
  });

  it('a bad setting stops the start', async () => {
    for (const bad of [-1, 1.5, '2']) await expect((async () => boot(newDb(), [], { limitsFromBuild: bad as number }).start())(), String(bad)).rejects.toThrow('limitsFromBuild must be a whole number');
  });
});
