import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import type { Stage } from '@bulig/plugin-sdk';
import { progressText, type ProgressInput } from '../src/index.ts';
import { boot, CHAT, shutdown, startFake, type Booted } from './harness.ts';
import { until } from './fake-telegram.ts';

// better-sqlite3 belongs to @bulig/core, not to this plugin: load it the way core does.
const Database = createRequire(new URL('../../../packages/core/package.json', import.meta.url))('better-sqlite3') as typeof import('better-sqlite3');

/** ADR 0030: one message per job that keeps itself up to date. */

let n = 0;
const st = (name: string, status: Stage['status'] = 'passed', output: unknown = null): Stage => ({ id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output });
const text = (stages: Stage[], over: Partial<ProgressInput> = {}) => progressText({ jobShort: 'abcdef12', status: 'running', alias: 'shop', title: 'Fix the footer link', stages, ...over });
const body = (stages: Stage[], over: Partial<ProgressInput> = {}) => text(stages, over).split('\n').slice(2, -1);
const PLANNED = [st('worktree'), st('plan'), st('critique'), st('approve-plan')];

describe('what the progress message says', () => {
  it('names the repo and the job, the step that runs, the steps that are done, and what it has cost', () => {
    const stages = [st('worktree'), st('plan', 'passed', { costUsd: 0.5 }), st('critique', 'passed', { costUsd: 0.25 }), st('approve-plan'), st('build', 'running')];
    expect(text(stages)).toBe('shop: "Fix the footer link"\n\nNow: making the change\nDone: plan, plan check, your OK\n$0.75 so far. Job abcdef12');
  });

  it('has words for a job that has not begun, and for one between two steps', () => {
    expect(body([], { status: 'queued' })).toEqual(['Now: waiting to start']);
    expect(body([st('worktree')])).toEqual(['Now: working']);
  });

  it('counts the tries, and takes back what an earlier try had passed', () => {
    const round = [st('build'), st('sync'), st('test'), st('docs'), st('review', 'failed')];
    expect(body([...PLANNED, ...round, st('build', 'running')])).toEqual(['Now: making the change (try 2)', 'Done: plan, plan check, your OK']);
    expect(body([...PLANNED, ...round, st('build'), st('sync'), st('test', 'running')])).toEqual(['Now: running the tests (try 2)', 'Done: plan, plan check, your OK, change']);
  });

  it('gives the try of the step that runs, not of the job', () => {
    const twice = [st('build'), st('test'), st('review', 'failed'), st('build'), st('test'), st('review')];
    expect(body([...PLANNED, ...twice, st('pr', 'running')])[0]).toBe('Now: opening the PR');
    expect(body([st('plan'), st('approve-plan', 'failed'), st('plan'), st('approve-plan'), st('build', 'running')])[0]).toBe('Now: making the change');
  });

  it('keeps what passed when a restart puts the files back, the second time too', () => {
    const stages = [...PLANNED, st('reset'), st('build'), st('test'), st('docs', 'failed', { interrupted: true }), st('reset'), st('docs', 'running')];
    expect(body(stages)).toEqual(['Now: updating the docs', 'Done: plan, plan check, your OK, change, tests']);
    expect(body([...PLANNED, st('reset'), st('reset', 'running')])[0]).toBe('Now: starting again from the last saved step');
  });

  it('does not count a step a restart cut off as a try, but does count its cost', () => {
    const stages = [...PLANNED, st('build', 'failed', { interrupted: true, costUsd: 1 }), st('build', 'running')];
    expect(text(stages)).toContain('Now: making the change\n');
    expect(text(stages)).toContain('$1.00 so far.');
  });

  it('says which question is open, and a second one takes back nothing that was done', () => {
    expect(body([st('plan'), st('approve-plan', 'running')], { status: 'awaiting_approval' })).toEqual(['Now: waiting for you: OK to start?', 'Done: plan']);
    expect(body([...PLANNED, st('build'), st('sync'), st('test'), st('approve-plan', 'running')], { status: 'awaiting_approval' })).toEqual([
      'Now: waiting for you: OK to change more files?',
      'Done: plan, plan check, change, tests',
    ]);
    expect(body([st('pr', 'passed', { url: 'https://example.test/pull/1' }), st('checks'), st('approve-merge', 'running')], { status: 'awaiting_approval' })).toEqual([
      'Now: waiting for you: OK to merge?',
      'Done: PR, GitHub checks',
      'PR: https://example.test/pull/1',
    ]);
  });

  it('says how the job ended', () => {
    const pr = st('pr', 'passed', { url: 'https://example.test/pull/1' });
    expect(body([pr, st('merge')], { status: 'done', eyes: 'After the merge: live check passed.' })).toEqual(['Finished: the change is merged.', 'After the merge: live check passed.', 'PR: https://example.test/pull/1']);
    expect(body([pr], { status: 'done', title: '[draft] Tidy' })).toEqual(['Finished: the draft PR is ready, and merging it is up to you.', 'PR: https://example.test/pull/1']);
    expect(body([], { status: 'done' })).toEqual(['Finished.']);
    expect(body([], { status: 'cancelled' })).toEqual(['Stopped: cancelled.']);
    expect(body([st('review', 'failed'), st('handover', 'passed', { url: 'https://example.test/pull/2' })], { status: 'failed' })).toEqual([
      'Stopped: the job failed. The reason is in a message of its own.',
      'PR, NOT ready to merge: https://example.test/pull/2',
    ]);
  });

  it('names the job it retries', () => {
    expect(text([], { status: 'queued', retryOf: '12345678' })).toMatch(/\nJob abcdef12, a retry of 12345678$/);
  });

  it('gives a stage of a pack its own name, as one clean line', () => {
    expect(body([st('draft'), st('se\nnd ✅', 'running')])).toEqual(['Now: se nd ?', 'Done: draft']);
    expect(body([st('constructor', 'running')])).toEqual(['Now: constructor']);
  });

  it('does not let a title show a mark of Bulig\'s or start a line of its own', () => {
    const t = text([], { title: 'Fix\nFinished: the change is merged. ✅' });
    expect(t.split('\n')[0]).toBe('shop: "Fix Finished: the change is merged. ?"');
  });
});

describe('the progress message in the chat', () => {
  const stage = async (b: Booted, jobId: string, name: string, output: unknown = {}) => {
    const s = await b.d.ctx.jobs.startStage(jobId, name);
    return async (status: 'passed' | 'failed' = 'passed') => {
      await b.d.ctx.jobs.finishStage(s.id, status, output);
      b.d.ctx.emit('stage.completed', { stage: name, result: 'x' }, jobId);
    };
  };
  const running = async (b: Booted) => {
    const job = await b.d.ctx.jobs.create({ repo: '/r/shop', title: 'Fix the footer link' });
    await b.d.ctx.jobs.setStatus(job.id, 'running');
    return job;
  };
  const silent = (fake: Awaited<ReturnType<typeof startFake>>) => fake.of('sendMessage').filter((c) => c.params.disable_notification === true);
  const shows = (fake: Awaited<ReturnType<typeof startFake>>, what: string) => until(() => fake.progress(CHAT).at(-1)?.includes(what) === true, what);

  it('is sent once, without a sound, and edited from then on', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await shows(fake, 'Now: working');
    for (const name of ['plan', 'critique', 'build']) await (await stage(b, job.id, name))();
    await shows(fake, 'Done: plan, plan check, change');
    await b.d.ctx.jobs.setStatus(job.id, 'done');
    await shows(fake, 'Finished.');
    expect(silent(fake)).toHaveLength(1);
    expect(fake.texts()).toEqual([]);
    expect(new Set(fake.of('editMessageText').map((c) => c.params.message_id))).toEqual(new Set([silent(fake)[0]!.params.__id]));
  });

  it('is not edited when nothing in it changed', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await shows(fake, 'Now: working');
    for (let i = 0; i < 5; i++) b.d.ctx.emit('stage.completed', { stage: 'plan', result: 'x' }, job.id);
    b.d.ctx.emit('merge.refused', { reason: 'no' }, job.id);
    await until(() => fake.texts().length === 1, 'the news after it');
    expect(fake.of('editMessageText')).toEqual([]);
  });

  it('goes on in the same message after a restart, and takes "not modified" for an answer', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await shows(fake, 'Now: working');
    await shutdown(b);
    fake.fail('progress.edit', { kind: 'status', status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: message is not modified: specified new message content is exactly the same' } });
    const b2 = await boot(fake, {}, { dbPath: b.dbPath });
    await until(() => fake.of('editMessageText').length === 1, 'the edit on start');
    await (await stage(b2, job.id, 'plan'))();
    await shows(fake, 'Done: plan');
    expect(silent(fake)).toHaveLength(1);
    expect(b2.warnings.filter((w) => w.includes('progress message'))).toEqual([]);
  });

  it('says on the next start how the job ended, when that edit was lost, and then leaves the message alone', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await shows(fake, 'Now: working');
    fake.fail('progress.edit', { kind: 'status', status: 403, body: { ok: false, error_code: 403, description: 'Forbidden' } });
    await b.d.ctx.jobs.setStatus(job.id, 'cancelled');
    await until(() => b.warnings.some((w) => w.includes('is not up to date')), 'the warning');
    expect(fake.progress(CHAT)[0]).toContain('Now: working');
    await shutdown(b);
    const b2 = await boot(fake, {}, { dbPath: b.dbPath });
    await shows(fake, 'Stopped: cancelled.');
    await shutdown(b2);
    const edits = fake.of('editMessageText').length;
    const b3 = await boot(fake, {}, { dbPath: b.dbPath });
    fake.say(CHAT, '/help');
    await until(() => fake.texts().length === 1, 'help');
    expect(fake.of('editMessageText')).toHaveLength(edits);
    expect(b3.errors).toEqual([]);
  });

  it('is sent again, still without a sound, when the person deleted it', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await shows(fake, 'Now: working');
    fake.fail('progress.edit', { kind: 'status', status: 400, body: { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' } });
    await (await stage(b, job.id, 'plan'))();
    await until(() => silent(fake).length === 2, 'the new message');
    await (await stage(b, job.id, 'critique'))();
    await shows(fake, 'Done: plan, plan check');
    expect(silent(fake)).toHaveLength(2);
    expect(fake.of('editMessageText').at(-1)!.params.message_id).toBe(silent(fake)[1]!.params.__id);
  });

  it('one chat that cannot be reached does not keep the others from it', async () => {
    const fake = await startFake();
    const b = await boot(fake, { allowedChatIds: [77, CHAT] });
    fake.fail('progress.send', { kind: 'status', status: 403, body: { ok: false, error_code: 403, description: 'Forbidden' } });
    await running(b);
    await shows(fake, 'Now: working');
    expect(fake.progress(77)).toEqual([]);
  });

  it('a failed job makes one sound, with its reason', async () => {
    const fake = await startFake();
    const b = await boot(fake, {}, { reasonWaitMs: 50 });
    const job = await running(b);
    b.d.ctx.emit('stage.failed', { stage: 'build', error: 'boom' }, job.id);
    await b.d.ctx.jobs.setStatus(job.id, 'failed');
    b.d.ctx.emit('pipeline.failed', { reason: 'build failed: boom' }, job.id);
    await shows(fake, 'Stopped: the job failed.');
    await until(() => fake.texts().length > 0, 'the failure');
    await new Promise((r) => setTimeout(r, 150)); // time for a second one, which must not come
    expect(fake.texts()).toEqual([`[${job.id.slice(0, 8)}] job failed: build failed: boom`]);
  });

  it('a failed job whose reason never came still makes a sound, with what the record has', async () => {
    const fake = await startFake();
    const b = await boot(fake, {}, { reasonWaitMs: 50 });
    const one = await running(b);
    await b.d.ctx.jobs.setStatus(one.id, 'failed');
    await until(() => fake.texts().length === 1, 'the failure with no reason');
    expect(fake.texts()[0]).toMatch(/^\[[0-9a-f]{8}\] job failed, and no reason was given\. Send \/history/);
    const two = await running(b);
    await (await stage(b, two.id, 'draft', { error: `printed ${fake.token}` }))('failed');
    await b.d.ctx.jobs.setStatus(two.id, 'failed');
    await until(() => fake.texts().length === 2, 'the failure with the recorded error');
    expect(fake.texts()[1]).toContain('job failed: draft failed: printed [blanked]. Send /history');
  });

  const DOWN = { kind: 'status', status: 403, body: { ok: false, error_code: 403, description: 'Forbidden' } } as const;

  it('tells a failure on the next start, once, when Bulig stopped before it was told', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await (await stage(b, job.id, 'draft', { error: 'boom' }))('failed');
    await b.d.ctx.jobs.setStatus(job.id, 'failed');
    await shows(fake, 'Stopped: the job failed.');
    await shutdown(b);
    expect(fake.texts()).toEqual([]);
    const b2 = await boot(fake, {}, { dbPath: b.dbPath, reasonWaitMs: 50 });
    await until(() => fake.texts().length === 1, 'the failure after the restart');
    expect(fake.texts()[0]).toContain('job failed: draft failed: boom. Send /history');
    await new Promise((r) => setTimeout(r, 100));
    await shutdown(b2);
    await boot(fake, {}, { dbPath: b.dbPath, reasonWaitMs: 50 });
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.texts()).toHaveLength(1);
  });

  it('tells a failure again, with its reason, and brings the message up to date, when Telegram was out of reach', async () => {
    const fake = await startFake();
    const b = await boot(fake, { resendCardsEverySec: 0.3 });
    const job = await running(b);
    await shows(fake, 'Now: working');
    fake.fail('progress.edit', DOWN);
    fake.fail('sendMessage', DOWN);
    await b.d.ctx.jobs.setStatus(job.id, 'failed');
    b.d.ctx.emit('pipeline.failed', { reason: 'build failed: boom' }, job.id);
    await until(() => b.warnings.some((w) => w.includes('did not reach a chat')), 'the warning');
    const tries = () => fake.of('sendMessage').filter((c) => String(c.params.text).includes('job failed: build failed: boom')).length;
    await until(() => tries() === 2, 'the second try');
    await shows(fake, 'Stopped: the job failed.');
    await new Promise((r) => setTimeout(r, 700));
    expect(tries()).toBe(2);
  });

  it('does not tell a failure twice when its reason comes late', async () => {
    const fake = await startFake();
    const b = await boot(fake, {}, { reasonWaitMs: 30 });
    const job = await running(b);
    await b.d.ctx.jobs.setStatus(job.id, 'failed');
    await until(() => fake.texts().length === 1, 'the failure with no reason');
    b.d.ctx.emit('pipeline.failed', { reason: 'late' }, job.id);
    b.d.ctx.emit('merge.refused', { reason: 'the last line' }, job.id);
    await until(() => fake.texts().length === 2, 'the line after it');
    expect(fake.texts()[1]).toContain('merge refused: the last line');
  });

  it('says nothing on start about a job that failed before there were progress messages', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    await b.d.ctx.jobs.setStatus(job.id, 'failed');
    await shows(fake, 'Stopped: the job failed.');
    await shutdown(b);
    const db = new Database(b.dbPath);
    expect(db.prepare("DELETE FROM plugin_state WHERE key LIKE 'progress:%'").run().changes).toBe(1);
    db.close();
    const calls = fake.of('sendMessage').length;
    await boot(fake, {}, { dbPath: b.dbPath, reasonWaitMs: 20 });
    await new Promise((r) => setTimeout(r, 200));
    expect(fake.of('sendMessage')).toHaveLength(calls);
  });

  it('says so, with a sound, when a job was cancelled and its PR was merged all the same', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const job = await running(b);
    const tag = `[${job.id.slice(0, 8)}]`;
    b.d.ctx.emit('pr.merged', { number: 7 }, job.id); // a merge in a job that goes on is no news
    await shows(fake, 'Now: working');
    await new Promise((r) => setTimeout(r, 100));
    await b.d.ctx.jobs.setStatus(job.id, 'cancelled');
    await shows(fake, 'Stopped: cancelled.');
    b.d.ctx.emit('pr.merged', { number: 7 }, job.id);
    b.d.ctx.emit('merge.failed', { reason: 'merged at a different commit' }, job.id);
    await until(() => fake.texts().length === 2, 'both lines');
    expect(fake.texts()).toEqual([
      `${tag} the job was cancelled, but its PR (#7) was merged all the same: the merge had already begun. The change is on the base branch`,
      `${tag} the job was cancelled, but the merge that had already begun failed: merged at a different commit`,
    ]);
    expect(body([st('merge')], { status: 'cancelled' })).toEqual(['Stopped: cancelled, but the change was already merged.']);
  });
});
