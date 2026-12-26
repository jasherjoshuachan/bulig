import type { Plugin, PluginContext } from '@bulig/plugin-sdk';
import channelCli from '@bulig/channel-cli';
import telegram from '@bulig/channel-telegram';
import monitor from '@bulig/monitor';
import selfDiagnosis from '@bulig/self-diagnosis';
import gateway from '@bulig/worker-gateway';
import { describe, expect, it } from 'vitest';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, openApproval, settle, types } from '../../../plugins/pipeline-dev/test/harness.ts';
import { CORE_PLUGINS } from '../src/commands.ts';
import { EVENT_WORDS, PACK_EVENTS, forbiddenEmits, limitPack } from '../src/pack-context.ts';

/** ADR 0021, Decision 5: a loaded pack works on the jobs of its own repositories, and says only what a pack may say. */
const MINE = '/ops';
const OTHER = '/app';
const NAME = 'ops-pack';

/** The real kernel and the real dev pipeline, with a pack that holds jobs.write, as the README says to grant. */
async function world(db = newDb(), subscribes: string[] = []) {
  let pack!: PluginContext;
  const errors: string[] = [];
  const emits = [...PACK_EVENTS, `${NAME}.note`];
  const plugin: Plugin = {
    manifest: { name: NAME, version: '0.1.0', sdk: '1', description: 'a pack', emits, subscribes, needs: ['channel.post', 'jobs.write'] },
    register(ctx) {
      pack = ctx;
      for (const s of subscribes) ctx.on(s, () => {});
    },
  };
  const human = fakeHuman();
  const github: { type: string; payload: unknown }[] = [];
  const k = boot(db, [fakeWorker({ test: 'VERDICT: PASS', review: 'VERDICT: PASS' }, []), fakeGithub(github), human.plugin, limitPack(NAME, plugin, emits, [MINE], '/home/me')], { packRepos: [MINE] }, {
    grants: { 'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request'], 'fake-human': ['approval.grant'], [NAME]: ['channel.post', 'jobs.write'] },
    logger: { debug() {}, info() {}, warn() {}, error: (m: string) => void errors.push(m) },
  });
  await k.start();
  return { k, pack, human, github, errors, db };
}

describe('the job calls of a pack', () => {
  it('cannot close an approval of a dev job, end it, or touch its stages', async () => {
    const w = await world();
    const job = await w.k.jobs.create({ repo: OTHER, title: 'Add multiply' });
    await settle(w.k);
    const stage = (await openApproval(w.k, job.id))!;
    const before = await types(w.k, job.id);
    // By an id it was never shown, then again after reading the job and its stages, which stays open to it.
    for (const read of [false, true]) {
      if (read) expect((await w.pack.jobs.stages(job.id)).some((s) => s.id === stage)).toBe(true);
      await expect(w.pack.jobs.finishStage(stage, 'passed')).rejects.toThrow(/pack "ops-pack" may not (finish stage|close the approval stage)/);
      for (const s of ['running', 'cancelled', 'done'] as const) await expect(w.pack.jobs.setStatus(job.id, s)).rejects.toThrow(/may not set the status of job .*\/app is not in pipeline-dev's packRepos/);
      for (const s of ['build', 'approve-merge']) await expect(w.pack.jobs.startStage(job.id, s)).rejects.toThrow(/may not open/);
    }
    await expect(w.pack.jobs.create({ repo: OTHER, title: 'x' })).rejects.toThrow(/may not create a job/);
    await expect(w.pack.jobs.setStatus('nope', 'running')).rejects.toThrow(/no such job/);
    await settle(w.k);
    expect(await types(w.k, job.id)).toEqual(before);
    expect(w.github.map((g) => g.type)).toEqual(['worktree.requested']);
  });

  it('do their work on a job of its own repo, but never on an approval stage', async () => {
    const w = await world();
    const job = await w.pack.jobs.create({ repo: `${MINE}/`, title: 'Write to Ana' });
    await w.pack.jobs.setStatus(job.id, 'running');
    const s = await w.pack.jobs.startStage(job.id, 'draft');
    expect((await w.pack.jobs.finishStage(s.id, 'passed', { a: 1 })).status).toBe('passed');
    await expect(w.pack.jobs.startStage(job.id, 'approve-send')).rejects.toThrow(/may not open the approval stage/);
    const asked = await w.k.jobs.startStage(job.id, 'approve-plan');
    await expect(w.pack.jobs.finishStage(asked.id, 'passed')).rejects.toThrow(/may not close the approval stage/);
    expect((await w.pack.jobs.setStatus(job.id, 'done')).status).toBe('done');
  });

  it('close a stage by the id alone after a restart', async () => {
    const w = await world();
    const job = await w.pack.jobs.create({ repo: MINE, title: 't' });
    const s = await w.pack.jobs.startStage(job.id, 'draft');
    await w.k.stop();
    const again = await world(w.db);
    expect((await again.pack.jobs.finishStage(s.id, 'failed')).status).toBe('failed');
  });
});

describe('the events of a pack', () => {
  it('are the four on the list and those under its own name', () => {
    const walkRounds = ['commit.requested', 'pr.requested', 'sync.requested', 'pipeline.failed', 'approval.requested', 'stage.completed', 'stage.failed', 'worktree.reset.requested', 'memory.add.requested', 'monitor.changed', 'merge.failed', 'ops-packs.x', 'ops-pack', '*'];
    expect(forbiddenEmits(NAME, [...walkRounds, ...PACK_EVENTS, 'ops-pack.note'])).toEqual(walkRounds);
  });
  it('EVENT_WORDS has the first word of every event a shipped plugin says or hears, so no pack name can stand for one', () => {
    const words = new Set<string>();
    for (const p of [...CORE_PLUGINS, gateway, monitor, telegram, channelCli, selfDiagnosis]) for (const t of [...(p.manifest.emits ?? []), ...(p.manifest.subscribes ?? [])]) words.add(t.split('.')[0]!);
    expect([...words].filter((x) => x !== '*' && !EVENT_WORDS.includes(x))).toEqual([]);
  });

  const good = (id: string): [string, Record<string, unknown>][] => [
    ['worktree.requested', { repoPath: MINE, branch: 'b' }],
    ['worktree.cleanup.requested', { repoPath: `${MINE}/`, branch: 'b' }],
    ['stage.requested', { stage: 'draft', prompt: 'p', model: 'm', mode: 'readonly', cwd: `${MINE}/.worktrees/${id}` }],
    ['channel.post.requested', { text: 'hi' }],
  ];

  it('go out on a job of its own repo', async () => {
    const w = await world();
    const job = await w.pack.jobs.create({ repo: MINE, title: 't' });
    for (const [t, p] of good(job.id)) w.pack.emit(t, p, job.id);
    await w.pack.emitCommitted('ops-pack.note', { n: 1 });
    await settle(w.k);
    expect((await types(w.k, job.id)).filter((t) => PACK_EVENTS.includes(t))).toEqual(PACK_EVENTS);
    expect(w.errors).toEqual([]);
  });

  it('are refused on another job or none, for another folder, and for a stage that may edit', async () => {
    const w = await world();
    const mine = await w.pack.jobs.create({ repo: MINE, title: 't' });
    const dev = await w.k.jobs.create({ repo: OTHER, title: 'dev' });
    await settle(w.k);
    await w.pack.jobs.get(dev.id);
    const before = [await types(w.k, mine.id), await types(w.k, dev.id)];
    for (const [t, p] of good(dev.id)) {
      expect(() => w.pack.emit(t, p, dev.id), t).toThrow(/may not emit .*packRepos/);
      expect(() => w.pack.emitCommitted(t, p, dev.id), t).toThrow(/may not emit .*packRepos/);
      expect(() => w.pack.emit(t, p), t).toThrow(/without a job/);
    }
    const stage = good(mine.id)[2]![1];
    for (const mode of ['edit', undefined]) expect(() => w.pack.emit('stage.requested', { ...stage, mode }, mine.id)).toThrow(/not "readonly"/);
    for (const cwd of [OTHER, `${MINE}/../app`, '/ops-evil', '.', undefined]) expect(() => w.pack.emit('stage.requested', { ...stage, cwd }, mine.id), String(cwd)).toThrow(/outside the job's repository/);
    for (const t of ['worktree.requested', 'worktree.cleanup.requested']) for (const repoPath of [OTHER, '~/../../ops', undefined]) expect(() => w.pack.emit(t, { repoPath, branch: 'main' }, mine.id)).toThrow(/not the job's repository/);
    expect(() => w.pack.emit('commit.requested', {}, mine.id)).toThrow(/did not declare/);
    await settle(w.k);
    expect([await types(w.k, mine.id), await types(w.k, dev.id)]).toEqual(before);
  });

  it('are refused at once on a job it knows, while another call still waits', async () => {
    const w = await world();
    const mine = await w.pack.jobs.create({ repo: MINE, title: 't' });
    const dev = await w.k.jobs.create({ repo: OTHER, title: 'dev' });
    await w.pack.jobs.get(dev.id);
    const open = w.pack.jobs.setStatus(mine.id, 'running');
    expect(() => w.pack.emit('channel.post.requested', { text: 'x' }, dev.id)).toThrow(/packRepos/);
    expect(() => w.pack.emit('worktree.requested', { repoPath: OTHER, branch: 'b' }, mine.id)).toThrow(/not the job's repository/);
    w.pack.emit('channel.post.requested', { text: 'after the status' }, mine.id);
    await open;
    await settle(w.k);
    expect((await types(w.k, mine.id)).slice(-2)).toEqual(['job.status', 'channel.post.requested']);
    expect(w.errors).toEqual([]);
  });

  it('keep their order when the job must be looked up first, and a refused one is logged by pack name', async () => {
    const w = await world();
    const mine = await w.k.jobs.create({ repo: MINE, title: 't' });
    const dev = await w.k.jobs.create({ repo: OTHER, title: 'dev' });
    await settle(w.k);
    const p = { text: 'one' };
    w.pack.emit('channel.post.requested', { text: 'to a dev job' }, dev.id);
    w.pack.emit('channel.post.requested', p, mine.id);
    p.text = 'changed after the call';
    w.pack.emit('ops-pack.note', {}, mine.id);
    const done = w.pack.jobs.setStatus(mine.id, 'running');
    w.pack.emit('channel.post.requested', { text: 'two' }, mine.id);
    await done;
    await settle(w.k);
    const log = (await w.k.history(mine.id)).slice(1);
    expect(log.map((e) => e.type)).toEqual(['channel.post.requested', 'ops-pack.note', 'job.status', 'channel.post.requested']);
    expect(log[0]!.payload).toEqual({ text: 'one' });
    expect(await types(w.k, dev.id)).not.toContain('channel.post.requested');
    expect(w.errors).toEqual([expect.stringMatching(/^pack "ops-pack": the event "channel\.post\.requested" was not sent: .*packRepos/)]);
    // A caller that waits hears it itself.
    const other = await w.k.jobs.create({ repo: OTHER, title: 'dev 2' });
    await expect(w.pack.emitCommitted('channel.post.requested', { text: 'x' }, other.id)).rejects.toThrow(/packRepos/);
  });
});
