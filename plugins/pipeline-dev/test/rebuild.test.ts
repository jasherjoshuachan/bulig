import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { buildCard } from '../../channel-telegram/src/card.ts';
import { decide } from '../src/index.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, settle, type Sent } from './harness.ts';

const PASS = 'All good.\nVERDICT: PASS';

async function run(models: { strong?: string; standard?: string; build?: string } | undefined, script: Record<string, string | string[]>, maxBuildAttempts = 4) {
  const sent: Sent[] = [];
  const human = fakeHuman();
  const k = boot(newDb(), [fakeWorker({ test: PASS, review: PASS, ...script }, sent), fakeGithub([]), human.plugin], { maxBuildAttempts, ...(models && { models }) });
  await k.start();
  const job = await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
  await settle(k);
  human.grant(job.id, 'plan');
  await settle(k);
  return sent;
}

describe('the model of the build stage', () => {
  it('is models.build, and moves no other stage', async () => {
    const sent = await run({ strong: 'big', standard: 'small', build: 'builder' }, {});
    expect(Object.fromEntries(sent.map((s) => [s.stage, s.model]))).toEqual({ plan: 'big', critique: 'big', build: 'builder', test: 'small', docs: 'small', review: 'big' });
  });
  it('is the standard one when models.build is not set', async () => {
    expect((await run({ standard: 'small' }, {})).find((s) => s.stage === 'build')!.model).toBe('small');
    expect((await run(undefined, {})).find((s) => s.stage === 'build')!.model).toBe('sonnet');
  });
});

describe('the plan card', () => {
  it('still shows what the critique objects to when the plan is far too long for it', async () => {
    const human = fakeHuman();
    const k = boot(newDb(), [fakeWorker({ plan: `PLAN START ${'case '.repeat(3000)}`, critique: 'OBJECTION: this breaks the restart.' }, []), fakeGithub([]), human.plugin], {});
    await k.start();
    await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
    await settle(k);
    const p = human.requests.at(-1)!.payload as { kind: string; summary: string; scope: string[]; facts: string[] };
    // As Telegram sends it, which cuts the text again to leave room for a long list of files.
    const [first] = buildCard({ jobShort: 'abc', kind: 'plan', summary: p.summary, facts: p.facts, scope: Array.from({ length: 40 }, (_, i) => `packages/some/long/folder/file-${i}.ts`) } as Parameters<typeof buildCard>[0], 4000);
    for (const text of [p.summary, first!]) {
      expect(text).toContain('OBJECTION: this breaks the restart.');
      expect(text).toContain('PLAN START');
    }
    expect(p.summary).toMatch(/\[cut: \d+ more characters\]/);
  });
});

describe('what a rebuild is told', () => {
  it('names the faults of every earlier round, newest first, after the ones to fix now', async () => {
    const sent = await run(undefined, { review: ['FAULT-ONE\nVERDICT: FAIL', 'FAULT-TWO\nVERDICT: FAIL', PASS], test: [PASS, 'FAULT-MID\nVERDICT: FAIL', PASS] });
    const builds = sent.filter((s) => s.stage === 'build').map((s) => s.prompt);
    expect(builds).toHaveLength(4);
    expect(builds[0]).not.toContain('Earlier builds were rejected');
    expect(builds[1]).toContain('FAULT-ONE');
    expect(builds[1]).not.toContain('Earlier builds were rejected');
    const order = ['The review stage rejected your last build', 'FAULT-TWO', 'Earlier builds were rejected', 'FAULT-MID', 'FAULT-ONE'].map((t) => builds[3]!.indexOf(t));
    expect(order.every((n) => n >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it('reaches the prompt whole: the newest at 12,000 characters, and three earlier ones', async () => {
    const long = (n: number) => `ROUND-${n} ${'x'.repeat(15_000)}\nVERDICT: FAIL`;
    const sent = await run(undefined, { review: [long(1), long(2), long(3), long(4), PASS] }, 5);
    const last = sent.filter((s) => s.stage === 'build').at(-1)!.prompt;
    expect([1, 2, 3, 4].map((n) => last.includes(`ROUND-${n} ${'x'.repeat(3900)}`))).toEqual([true, true, true, true]);
    expect(last).toContain(`ROUND-4 ${'x'.repeat(11_900)}`);
  });

  it('is cut to size, so a long history cannot crowd out the newest review', () => {
    const stage = (name: string, status: string, output: unknown = {}) => ({ id: `${name}-${Math.random()}`, name, status, output }) as unknown as Stage;
    const round = (text: string) => [stage('build', 'passed'), stage('sync', 'passed'), stage('test', 'passed'), stage('docs', 'passed'), stage('review', 'failed', { result: text, verdict: 'FAIL' })];
    const start = [stage('worktree', 'passed'), stage('plan', 'passed', { scope: ['a.ts'] }), stage('critique', 'passed'), stage('approve-plan', 'passed')];
    const texts = [1, 2, 3, 4, 5].map((n) => `ROUND-${n} ${'x'.repeat(9000)}`);
    const next = decide({ status: 'running' }, [...start, ...texts.flatMap(round)], 9) as { name: string; feedback: string };
    expect(next.name).toBe('build');
    expect(next.feedback).toContain(texts[4]!);
    expect([1, 2, 3, 4].map((n) => next.feedback.includes(`ROUND-${n} `))).toEqual([false, true, true, true]);
    expect(next.feedback.length).toBeLessThan(9100 + 3 * 4200 + 400);
  });
});
