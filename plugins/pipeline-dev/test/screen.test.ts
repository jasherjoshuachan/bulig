import { describe, expect, it } from 'vitest';
import { definePlugin, type Plugin } from '@bulig/plugin-sdk';
import { refusalError, UNCHECKED_NOTE, type ScreenNote } from '@bulig/secret-scan';
import { boot, fakeGithub, fakeHuman, newDb, settle, stageNames, SCOPE_BLOCK } from './harness.ts';

/**
 * pipeline-dev enforcing the worker's screen (ADR 0017 point 5, order of work step 4). A refused stage is a failed attempt whose
 * record holds only the note: no text the stage wrote, and nothing is committed (a refusal note carries no patch). A flagged stage
 * goes on, and its note shows on the next card, built from kinds and places only.
 */
const LEAK = ['fake', 'leaked', 'value', 'qwertyuiop'].join('');
const PASS = 'All good.\nVERDICT: PASS';

type Emit = { type: 'stage.completed' | 'stage.failed'; payload: Record<string, unknown> };
/** A worker that answers each stage with the payload given for it, or a plain pass. */
function scriptedWorker(script: Record<string, (stage: string) => Emit>): Plugin {
  return definePlugin({
    manifest: { name: 'fake-worker', version: '0.1.0', sdk: '1', description: 'test worker', subscribes: ['stage.requested'], emits: ['stage.completed', 'stage.failed'] },
    register(ctx) {
      ctx.on('stage.requested', (e) => {
        const stage = (e.payload as { stage: string }).stage;
        const out = script[stage]?.(stage) ?? { type: 'stage.completed', payload: { stage, ok: true, result: stage === 'plan' ? `A plan\n\n${SCOPE_BLOCK}` : stage === 'test' || stage === 'review' ? PASS : 'done' } };
        ctx.emit(out.type, out.payload, e.jobId);
      });
    },
  });
}

function rig(script: Record<string, (stage: string) => Emit>, behaviour: Parameters<typeof fakeGithub>[1] = {}) {
  const github: { type: string; payload: unknown }[] = [];
  const human = fakeHuman();
  const k = boot(newDb(), [scriptedWorker(script), fakeGithub(github, behaviour), human.plugin]);
  return { k, github, human };
}
const refusal: ScreenNote = { refused: true, kinds: ['known-value'], fields: ['changes.added[]'] };
const outputOf = async (k: ReturnType<typeof rig>['k'], jobId: string, name: string) => (await k.jobs.stages(jobId)).filter((s) => s.name === name).at(-1)?.output as Record<string, unknown>;

describe('a refused stage is a failed attempt that keeps only the note', () => {
  it('stage.failed with a refusal: the record and the reason are made from the note, whatever text came with it', async () => {
    const r = rig({ plan: (stage) => ({ type: 'stage.failed', payload: { stage, error: `worker text ${LEAK}`, result: LEAK, patch: LEAK, evidence: [{ target: LEAK }], screen: { ...refusal, fields: ['result', 'not-a-field'] } } }) });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    expect((await r.k.jobs.get(job.id))!.status).toBe('failed');
    const note: ScreenNote = { refused: true, kinds: ['known-value'], fields: ['result'] };
    expect(await outputOf(r.k, job.id, 'plan')).toEqual({ error: refusalError(note), screen: note });
    const failed = (await r.k.history(job.id)).find((e) => e.type === 'pipeline.failed')!;
    expect((failed.payload as { reason: string }).reason).toBe(`plan failed: ${refusalError(note)}`);
    // The worker's own event is the record of what it sent; everything pipeline-dev wrote after it holds none of the text.
    expect(JSON.stringify(failed)).not.toContain(LEAK);
    expect(JSON.stringify(await r.k.jobs.stages(job.id))).not.toContain(LEAK);
  });

  it('stage.completed carrying a refusal (from any source): nothing is committed, the result is not kept, the job fails', async () => {
    const r = rig({ build: (stage) => ({ type: 'stage.completed', payload: { stage, ok: true, result: `built ${LEAK}`, screen: refusal } }) });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    r.human.grant(job.id, 'plan');
    await settle(r.k);
    expect(r.github.map((g) => g.type)).toEqual(['worktree.requested', 'worktree.cleanup.requested']);
    expect((await r.k.jobs.get(job.id))!.status).toBe('failed');
    expect(await outputOf(r.k, job.id, 'build')).toEqual({ error: refusalError(refusal), screen: refusal });
    expect(JSON.stringify(await r.k.jobs.stages(job.id))).not.toContain(LEAK);
    expect(await stageNames(r.k, job.id)).toContain('build:failed');
  });

  it('a refused plan never reaches a card', async () => {
    const r = rig({ plan: (stage) => ({ type: 'stage.completed', payload: { stage, ok: true, result: `A plan ${LEAK}\n\n${SCOPE_BLOCK}`, screen: refusal } }) });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    expect(r.human.requests).toHaveLength(0);
    expect((await r.k.jobs.get(job.id))!.status).toBe('failed');
  });

  it('the unchecked refusal reads as one', async () => {
    const r = rig({ plan: (stage) => ({ type: 'stage.failed', payload: { stage, error: 'x', screen: { ...UNCHECKED_NOTE } } }) });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    expect(await outputOf(r.k, job.id, 'plan')).toEqual({ error: refusalError(UNCHECKED_NOTE), screen: { ...UNCHECKED_NOTE } });
  });

  it('a stage.failed with no note, or a note that is not one, fails as it always did, with its own error', async () => {
    const r = rig({ plan: (stage) => ({ type: 'stage.failed', payload: { stage, error: 'claude exited with code 1', screen: 'refused' } }) });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    expect(await outputOf(r.k, job.id, 'plan')).toEqual({ error: 'claude exited with code 1' });
  });
});

describe('a flagged stage goes on, and its note is on the next card', () => {
  const flag = (fields: string[]) => ({ refused: false, flagged: true, kinds: ['random-string'], fields });

  it('the plan card shows the flag of the plan and the critique, kinds and places only, in the facts and not in the model\'s text', async () => {
    const r = rig({
      plan: (stage) => ({ type: 'stage.completed', payload: { stage, ok: true, result: `A plan\n\n${SCOPE_BLOCK}`, screen: flag(['result', 'made-up']) } }),
      critique: (stage) => ({ type: 'stage.completed', payload: { stage, ok: true, result: 'Fine.', screen: flag(['evidence[].target']) } }),
    });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    const card = r.human.requests.at(-1)!.payload as { summary: string; facts: string[] };
    // The flag is Bulig's own line, built from the stored note: it is in `facts`, and the model's `summary` carries none of it.
    expect(card.facts[0]).toMatch(/^SCREEN /);
    expect(card.facts).toContain('plan: random-string in result');
    expect(card.facts).toContain('critique: random-string in evidence[].target');
    expect(card.facts.join('\n')).not.toContain('made-up');
    expect(card.summary).not.toContain('SCREEN');
    expect(await outputOf(r.k, job.id, 'plan')).toMatchObject({ screen: flag(['result']) });
  });

  it('the merge card shows the flag of the build', async () => {
    const r = rig({ build: (stage) => ({ type: 'stage.completed', payload: { stage, ok: true, result: 'built', screen: flag(['changes.added[]']) } }) });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    const plan = r.human.requests.at(-1)!.payload as { facts: string[] };
    expect(plan.facts).toEqual([]);
    r.human.grant(job.id, 'plan');
    await settle(r.k);
    // The flag does not stop the commit: shape hits are warnings.
    expect(r.github.map((g) => g.type)).toContain('commit.requested');
    const merge = r.human.requests.at(-1)!.payload as { kind: string; summary: string; facts: string[] };
    expect(merge.kind).toBe('merge');
    expect(merge.facts).toContain('build: random-string in changes.added[]');
  });
});

describe('the github door\'s note (ADR 0017 point 5, order of work step 5)', () => {
  const door = (kinds: string[], fields: string[]) => ({ refused: false, flagged: true, kinds, fields });

  it('the merge card shows what the door flagged in the commit, the PR and the worker\'s own flag together, kinds and places only', async () => {
    const r = rig(
      { build: (stage) => ({ type: 'stage.completed', payload: { stage, ok: true, result: 'built', screen: { refused: false, flagged: true, kinds: ['random-string'], fields: ['changes.added[]'] } } }) },
      { commitScreen: door(['aws-access-key-id'], ['commit.message', 'not-a-field']), prScreen: door(['jwt'], ['pr.title']) },
    );
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    r.human.grant(job.id, 'plan');
    await settle(r.k);
    const merge = r.human.requests.at(-1)!.payload as { kind: string; summary: string; facts: string[] };
    expect(merge.kind).toBe('merge');
    const facts = merge.facts.join('\n');
    expect(merge.facts.some((f) => f.startsWith('SCREEN'))).toBe(true);
    expect(facts).toContain('build: aws-access-key-id, random-string in changes.added[], commit.message');
    expect(facts).toContain('test: aws-access-key-id in commit.message');
    expect(facts).toContain('pr: jwt in pr.title');
    expect(facts).not.toContain('not-a-field');
    expect(merge.summary).not.toContain('SCREEN');
    expect(await outputOf(r.k, job.id, 'pr')).toMatchObject({ screen: door(['jwt'], ['pr.title']) });
  });

  it('keeps nothing from a door note that is not a flag, and a clean commit and PR add no block', async () => {
    const r = rig({}, { commitScreen: 'refused', prScreen: { refused: false, kinds: ['jwt'], fields: ['pr.title'] } });
    await r.k.start();
    const job = await r.k.jobs.create({ repo: '/repo', title: 'Do a thing', body: 'details' });
    await settle(r.k);
    r.human.grant(job.id, 'plan');
    await settle(r.k);
    const merge = r.human.requests.at(-1)!.payload as { summary: string; facts: string[] };
    expect(merge.facts.join('\n')).not.toContain('SCREEN');
    expect(merge.summary).not.toContain('SCREEN');
    expect(await outputOf(r.k, job.id, 'pr')).not.toHaveProperty('screen');
  });
});
