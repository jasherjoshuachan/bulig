import { definePlugin, type PluginContext } from '@bulig/plugin-sdk';
import { describe, expect, it } from 'vitest';
import pipeline, { isPackRepo, parsePackRepos } from '../src/index.ts';
import { withoutPackJobs } from '../src/pack-repos.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, openApproval, settle, types, type Script, type Sent } from './harness.ts';

/** ADR 0021, Decision 3: the dev pipeline leaves every job on a repo in `packRepos` alone. */
const PACK = '/ops';
const packRepos = [PACK];

function rig(config = {}, db = newDb(), script: Script = {}) {
  script = { test: 'VERDICT: PASS', review: 'VERDICT: PASS', ...script };
  const worker: Sent[] = [];
  const github: { type: string; payload: unknown }[] = [];
  const human = fakeHuman();
  const k = boot(db, [fakeWorker(script, worker), fakeGithub(github), human.plugin], config);
  return { k, worker, github, human, db };
}

describe('the packRepos list', () => {
  it('takes folders, and compares them as eyes and repoInstructions do', () => {
    const repos = parsePackRepos(['~/work/ops/', '/srv/a/../ops'], '/home/me');
    expect(repos).toEqual(['/home/me/work/ops', '/srv/ops']);
    for (const same of ['/home/me/work/ops', '/home/me/work/ops/', '~/work/ops', '/srv/./ops']) expect(isPackRepo(repos, same, '/home/me'), same).toBe(true);
    for (const other of ['/home/me/work/ops2', '/home/me/work', '/home/me/work/ops/sub', '']) expect(isPackRepo(repos, other, '/home/me'), other).toBe(false);
    expect(parsePackRepos(undefined)).toEqual([]);
  });
  it('refuses anything it could read as another folder, naming the entry', () => {
    expect(() => parsePackRepos('/ops')).toThrow(/packRepos must be a list/);
    for (const bad of ['ops', './ops', '', 7, null, '~other/ops']) expect(() => parsePackRepos(['/ok', bad]), String(bad)).toThrow(/packRepos\[1\] must be a folder path/);
  });
  it('stops the start when the list is wrong', async () => {
    await expect(rig({ packRepos: ['ops'] }).k.start()).rejects.toThrow(/packRepos\[0\]/);
  });
});

describe('a job on a pack repo', () => {
  it('is not started, and a dev job next to it runs as before', async () => {
    const r = rig({ packRepos });
    await r.k.start();
    const mine = await r.k.jobs.create({ repo: `${PACK}/`, title: 'Write to Ana' });
    const dev = await r.k.jobs.create({ repo: '/repo', title: 'Add multiply' });
    await settle(r.k);
    expect(await types(r.k, mine.id)).toEqual(['job.created']);
    expect((await r.k.jobs.get(mine.id))!.status).toBe('queued');
    expect((await r.k.jobs.get(dev.id))!.status).toBe('awaiting_approval');
    r.human.grant(dev.id, 'plan');
    await settle(r.k);
    r.human.grant(dev.id, 'merge');
    await settle(r.k);
    expect((await r.k.jobs.get(dev.id))!.status).toBe('done');
  });

  // Goes through manifest.subscribes, so a handler added later is in here with no change to this file.
  it('gets no answer to any event the pipeline listens for, whatever stage is open', async () => {
    const kernelOnly = ['kernel.started', 'job.created', 'job.status'];
    const said = pipeline.manifest.subscribes!.filter((t) => !kernelOnly.includes(t));
    const stageNames = ['worktree', 'plan', 'critique', 'approve-plan', 'build', 'sync', 'test', 'docs', 'review', 'pr', 'checks', 'approve-merge', 'merge', 'deploy', 'live', 'revert', 'approve-revert'];
    const runAll = async (config: object) => {
      let pack!: PluginContext;
      const plugin = definePlugin({
        manifest: { name: 'pack', version: '0.1.0', sdk: '1', description: 'a pack', emits: said, needs: ['jobs.write', 'approval.grant'] },
        register: (ctx) => void (pack = ctx),
      });
      const k = boot(newDb(), [plugin], config, { grants: { 'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request'], pack: ['jobs.write', 'approval.grant'] } });
      await k.start();
      let extra = 0;
      const answered = new Set<string>();
      for (const type of said) {
        for (const name of stageNames) {
          const job = await pack.jobs.create({ repo: PACK, title: 't' });
          await pack.jobs.setStatus(job.id, 'running');
          const stage = await pack.jobs.startStage(job.id, name);
          await settle(k);
          const before = (await k.history(job.id)).length;
          const payload = { jobId: job.id, stage: name, stageId: stage.id, kind: name.replace('approve-', ''), ok: true, result: 'VERDICT: PASS', error: 'x', reason: 'x', cwd: '/x', branch: 'b', number: 1, url: 'https://example.test/1', headSha: 'a'.repeat(40), sha: 'b'.repeat(40), count: 1 };
          pack.emit(type, payload, job.id);
          // And with the job named in the payload alone, as an approval may be.
          pack.emit(type, payload);
          await settle(k);
          const grew = (await k.history(job.id)).length - before - 1;
          const open = (await k.jobs.stages(job.id)).filter((s) => s.status === 'running').map((s) => s.name);
          if (grew > 0 || open.join() !== name) answered.add(type);
          extra += grew;
        }
      }
      return { answered: [...answered], extra };
    };
    expect(await runAll({ packRepos })).toEqual({ answered: [], extra: 0 });
    // The same events do move a dev job, so the silence above is not the test's own.
    expect((await runAll({})).answered.length).toBeGreaterThan(10);
  }, 120_000);

  it('is not resumed after a restart, and neither is a dev job that was open there when the repo was listed', async () => {
    const db = newDb();
    const first = rig({}, db, { plan: () => 'hang' });
    await first.k.start();
    const old = await first.k.jobs.create({ repo: PACK, title: 'an old dev job' });
    const dev = await first.k.jobs.create({ repo: '/repo', title: 'a dev job' });
    await settle(first.k);
    await first.k.stop();

    const second = rig({ packRepos }, db);
    const before = await types(second.k, old.id);
    await second.k.start();
    await settle(second.k);
    expect(await types(second.k, old.id)).toEqual(before);
    expect((await second.k.jobs.get(old.id))!.status).toBe('running');
    expect((await second.k.jobs.get(dev.id))!.status).toBe('awaiting_approval');
    expect(second.worker.every((s) => s.jobId === dev.id)).toBe(true);
  });

  it('keeps the order of events on a dev job when the look at another job takes a read', async () => {
    const r = rig({ packRepos });
    await r.k.start();
    const devs = await Promise.all([1, 2, 3].map((n) => r.k.jobs.create({ repo: n === 2 ? PACK : `/repo${n}`, title: `job ${n}` })));
    await settle(r.k);
    for (const n of [0, 2]) {
      r.human.grant(devs[n]!.id, 'plan', (await openApproval(r.k, devs[n]!.id)) ?? null);
      // A second tap on the same card, right behind the first, must still count as the second one.
      r.human.deny(devs[n]!.id);
    }
    await settle(r.k);
    for (const n of [0, 2]) expect(r.worker.filter((w) => w.jobId === devs[n]!.id).map((w) => w.stage)).toContain('build');
  });

  it('looks a job up twice, and then lets the handler have the event', async () => {
    const run = async (fails: number, repo: string) => {
      let left = fails;
      let handler!: (e: never) => Promise<void>;
      const ctx = withoutPackJobs(
        {
          on: (_: string, h: typeof handler) => void (handler = h),
          jobs: { get: async (id: string) => (left-- > 0 ? Promise.reject(new Error('the store timed out')) : { id, repo }) },
        } as unknown as PluginContext,
        packRepos,
      );
      const heard: string[] = [];
      ctx.on('stage.completed', (e) => void heard.push(e.type));
      await handler({ type: 'stage.completed', jobId: 'j', payload: {} } as never);
      return heard.length;
    };
    expect(await run(1, '/repo')).toBe(1);
    expect(await run(1, PACK)).toBe(0);
    expect(await run(2, '/repo')).toBe(1);
  });
});
