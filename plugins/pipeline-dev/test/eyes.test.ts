import { describe, expect, it } from 'vitest';
import { until } from '../../channel-telegram/test/fake-telegram.ts';
import { boot, fakeEyes, fakeGithub, fakeHuman, fakeWorker, newDb, settle, stageNames, type EyesBehaviour, type GithubBehaviour, type Sent } from './harness.ts';
import { parseEyes } from '../src/eyes.ts';
import type { PipelineConfig } from '../src/index.ts';

// The pipeline after the merge (ADR 0015): deploy wait, live check, revert offer, revert PR. The fakes stand in for github and live-check.

const PASS = 'All good.\nVERDICT: PASS';
const SHA = 'a'.repeat(40);
const CHECK = 'https://example.test/';
const EYES = {
  site: {
    path: '/repo',
    deploy: { source: 'github', environment: 'Production', timeoutMs: 600_000, pollMs: 15_000 },
    checks: [{ url: CHECK, expectText: 'Welcome' }],
    settleMs: 0,
    retryDelayMs: 0,
  },
};

function rig(o: { config?: PipelineConfig; gh?: GithubBehaviour; eyes?: EyesBehaviour; db?: string } = {}) {
  const db = o.db ?? newDb();
  const worker: Sent[] = [];
  const github: { type: string; payload: unknown }[] = [];
  const eyesSent: { type: string; payload: unknown }[] = [];
  const human = fakeHuman();
  const k = boot(
    db,
    [fakeWorker({ test: PASS, review: PASS }, worker), fakeGithub(github, { merged: { mergeSha: SHA, base: 'main' }, ...o.gh }), fakeEyes(eyesSent, o.eyes), human.plugin],
    { eyes: EYES, ...o.config },
  );
  return { k, db, worker, github, eyes: eyesSent, human };
}

/** Run a job up to and through the merge. */
async function toMerge(r: ReturnType<typeof rig>) {
  await r.k.start();
  const job = await r.k.jobs.create({ repo: '/repo', title: 'Add multiply', body: 'x' });
  await settle(r.k);
  r.human.grant(job.id, 'plan');
  await settle(r.k);
  r.human.grant(job.id, 'merge');
  await settle(r.k);
  return job;
}
const statusOf = async (r: ReturnType<typeof rig>, id: string) => (await r.k.jobs.get(id))!.status;
const eyesStages = async (r: ReturnType<typeof rig>, id: string) => (await stageNames(r.k, id)).slice((await stageNames(r.k, id)).indexOf('merge:passed') + 1);

describe('the Eyes after the merge', () => {
  it('waits for the deploy of the merge commit, looks at the site, and ends done when it is fine', async () => {
    const r = rig();
    const job = await toMerge(r);
    expect(await statusOf(r, job.id)).toBe('done');
    expect(r.eyes.map((e) => e.type)).toEqual(['deploy.requested', 'live.requested']);
    const merge = (await r.k.jobs.stages(job.id)).find((s) => s.name === 'merge')!;
    expect(r.eyes[0]!.payload).toEqual({ source: 'github', repoPath: '/repo', sha: SHA, environment: 'Production', deadline: Date.parse(merge.endedAt!) + 600_000, pollMs: 15_000 });
    expect(r.eyes[1]!.payload).toEqual({ sha: SHA, checks: [{ url: CHECK, expectStatus: 200, expectText: 'Welcome', timeoutMs: 10_000 }], settleMs: 0, attempts: 3, retryDelayMs: 0 });
    expect(await eyesStages(r, job.id)).toEqual(['deploy:passed', 'live:passed']);
    expect(r.human.requests.map((e) => (e.payload as { kind: string }).kind)).toEqual(['plan', 'merge']);
  });

  it('a repo with no Eyes entry gets one skipped deploy stage and ends done at the merge, asking nothing', async () => {
    const r = rig({ config: { eyes: undefined } });
    const job = await toMerge(r);
    expect(await statusOf(r, job.id)).toBe('done');
    expect(r.eyes).toEqual([]);
    const deploy = (await r.k.jobs.stages(job.id)).find((s) => s.name === 'deploy')!;
    expect(deploy.status).toBe('passed');
    expect(deploy.output).toEqual({ skipped: 'no Eyes entry for this repo' });
  });

  it('the merge card says that merging goes live, only for a repo with an Eyes entry', async () => {
    for (const [eyes, says] of [[EYES, true], [undefined, false]] as const) {
      const r = rig({ config: { eyes } });
      await toMerge(r);
      const [plan, merge] = r.human.requests.map((e) => JSON.stringify((e.payload as { safe: unknown }).safe));
      expect(merge!.includes('{"ok":false,"text":"Merging also puts this on the live site"}')).toBe(says);
      expect(plan).not.toContain('live site');
    }
  });

  it('skips, and says so, when the merge commit is not on record', async () => {
    const r = rig({ gh: { merged: {} } });
    const job = await toMerge(r);
    expect(await statusOf(r, job.id)).toBe('done');
    expect(r.eyes).toEqual([]);
    expect((await r.k.jobs.stages(job.id)).find((s) => s.name === 'deploy')!.output).toEqual({ skipped: 'the merge commit is not on record' });
  });

  it('sends a url-source deploy request for a repo whose deploy is a version URL', async () => {
    const r = rig({ config: { eyes: { site: { ...EYES.site, deploy: { source: 'url', url: 'https://example.test/version' } } } } });
    const job = await toMerge(r);
    expect(r.eyes[0]!.payload).toMatchObject({ source: 'url', url: 'https://example.test/version', sha: SHA, pollMs: 15_000 });
    expect(r.eyes[0]!.payload).not.toHaveProperty('repoPath');
    expect(await statusOf(r, job.id)).toBe('done');
  });

  it('skips the live stage when the repo has a deploy block but no checks', async () => {
    const r = rig({ config: { eyes: { site: { path: '/repo', deploy: { source: 'github', environment: 'Production' } } } } });
    const job = await toMerge(r);
    expect(r.eyes.map((e) => e.type)).toEqual(['deploy.requested']);
    expect(await eyesStages(r, job.id)).toEqual(['deploy:passed', 'live:passed']);
    expect(await statusOf(r, job.id)).toBe('done');
  });

  it('a failing live check offers a revert; a tap opens the revert PR and the job ends done', async () => {
    const r = rig({ eyes: { live: [{ kind: 'failing', reason: '1 of 1 checks failing after 3 tries each' }] } });
    const job = await toMerge(r);
    expect(await statusOf(r, job.id)).toBe('awaiting_approval');
    const card = r.human.requests.at(-1)!.payload as Record<string, unknown>;
    expect(card).toMatchObject({ kind: 'revert', url: 'https://example.test/pull/1', headSha: SHA });
    expect(String(card.summary)).toContain('1 of 1 checks failing');
    expect(String(card.summary)).toContain(`${CHECK}: answered 500, expected 200`);

    r.human.grant(job.id, 'revert');
    await settle(r.k);
    const asked = r.eyes.find((e) => e.type === 'revert.requested')!.payload as Record<string, unknown>;
    expect(asked).toMatchObject({ repoPath: '/repo', number: 1, mergeSha: SHA, base: 'main', branch: `bulig/revert-1-${job.id.slice(0, 8)}`, title: 'Revert "Add multiply" (#1)' });
    expect(String(asked.body)).toContain('Bulig does not merge it');
    expect(await statusOf(r, job.id)).toBe('done');
    expect(await eyesStages(r, job.id)).toEqual(['deploy:passed', 'live:failed', 'approve-revert:passed', 'revert:passed']);
    expect((await r.k.jobs.stages(job.id)).at(-1)!.output).toEqual({ url: 'https://example.test/pull/2', number: 2, headSha: 'b'.repeat(40) });
  });

  it('a host that says the build failed is offered a revert too', async () => {
    const r = rig({ eyes: { deploy: [{ kind: 'failed', reason: 'the host reported the deploy as failure' }] } });
    const job = await toMerge(r);
    expect(await statusOf(r, job.id)).toBe('awaiting_approval');
    expect(String((r.human.requests.at(-1)!.payload as { summary: string }).summary)).toContain('the host reported the deploy as failure');
    expect(r.eyes.map((e) => e.type)).toEqual(['deploy.requested']);
  });

  it('a deploy that timed out, or a check that could not run, is reported and the job ends done with nothing offered', async () => {
    for (const eyes of [{ deploy: [{ kind: 'timeout' as const, reason: 'r' }] }, { live: [{ kind: 'error' as const, reason: 'r' }] }]) {
      const r = rig({ eyes });
      const job = await toMerge(r);
      expect(await statusOf(r, job.id)).toBe('done');
      expect(r.human.requests.map((e) => (e.payload as { kind: string }).kind)).toEqual(['plan', 'merge']);
    }
  });

  it('a denied revert keeps the change: the job ends done, not cancelled, and nothing is reverted', async () => {
    const r = rig({ eyes: { live: [{ kind: 'failing', reason: 'r' }] } });
    const job = await toMerge(r);
    r.human.deny(job.id);
    await settle(r.k);
    expect(await statusOf(r, job.id)).toBe('done');
    expect(r.eyes.some((e) => e.type === 'revert.requested')).toBe(false);
    expect((await r.k.jobs.stages(job.id)).at(-1)).toMatchObject({ name: 'approve-revert', status: 'failed', output: { deniedBy: 'fake-human' } });
  });

  it('a revert that conflicts ends the job done, with the files on record', async () => {
    const r = rig({ eyes: { live: [{ kind: 'failing', reason: 'r' }], revert: [{ error: 'conflicts in a.ts', conflicts: ['a.ts'] }] } });
    const job = await toMerge(r);
    r.human.grant(job.id, 'revert');
    await settle(r.k);
    expect(await statusOf(r, job.id)).toBe('done');
    expect((await r.k.jobs.stages(job.id)).at(-1)).toMatchObject({ name: 'revert', status: 'failed', output: { reason: 'conflicts in a.ts', conflicts: ['a.ts'] } });
  });

  it('a cancel during the deploy wait stops the watching: the stage closes stopped and the job ends done', async () => {
    const r = rig({ eyes: { deploy: ['hang'] } });
    const job = await toMerge(r);
    expect(await statusOf(r, job.id)).toBe('running');
    await r.k.bus.emit({ type: 'cancel.requested', source: 'fake-human', payload: { jobId: job.id }, jobId: job.id });
    await settle(r.k);
    expect(await statusOf(r, job.id)).toBe('done');
    expect((await r.k.jobs.stages(job.id)).at(-1)).toMatchObject({ name: 'deploy', status: 'failed', output: { stopped: true } });
  });

  it('a cancel while the revert offer is open closes it as stopped and ends the job done', async () => {
    const r = rig({ eyes: { live: [{ kind: 'failing', reason: 'r' }] } });
    const job = await toMerge(r);
    await r.k.bus.emit({ type: 'cancel.requested', source: 'fake-human', payload: { jobId: job.id }, jobId: job.id });
    await settle(r.k);
    expect(await statusOf(r, job.id)).toBe('done');
    expect((await r.k.jobs.stages(job.id)).at(-1)).toMatchObject({ name: 'approve-revert', status: 'failed', output: { stopped: true } });
  });

  it('a restart during the deploy wait asks again with the same deadline', async () => {
    const first = rig({ eyes: { deploy: ['hang'] } });
    const job = await toMerge(first);
    const before = first.eyes[0]!.payload as { deadline: number };
    await first.k.stop();

    const second = rig({ db: first.db });
    await second.k.start();
    await until(async () => (await second.k.jobs.get(job.id))!.status === 'done', 'the job to end');
    expect(second.eyes.map((e) => e.type)).toEqual(['deploy.requested', 'live.requested']);
    expect((second.eyes[0]!.payload as { deadline: number }).deadline).toBe(before.deadline);
    expect((await stageNames(second.k, job.id)).filter((s) => s.startsWith('deploy'))).toEqual(['deploy:failed', 'deploy:passed']);
  });

  it('a revert offer that was never sent is asked again on start, under a new stage', async () => {
    const first = rig({ eyes: { live: [{ kind: 'failing', reason: 'r' }] } });
    const job = await toMerge(first);
    await first.k.stop();
    // The offer's stage was saved but its question never noted as sent: what a crash between the two leaves.
    const { SqliteStore } = await import('@bulig/core');
    const s = new SqliteStore(first.db);
    await s.setState('pipeline-dev', `asked:${job.id}`, 'nothing');
    await s.close();

    const second = rig({ db: first.db, eyes: { live: [{ kind: 'failing', reason: 'r' }] } });
    await second.k.start();
    await until(() => second.human.requests.length === 1, 'the revert offer, asked again');
    expect((second.human.requests[0]!.payload as { kind: string }).kind).toBe('revert');
    expect(await second.k.jobs.get(job.id)).toMatchObject({ status: 'awaiting_approval' });
  });
});

describe('the eyes config', () => {
  it('fills in the defaults and expands ~', () => {
    expect(parseEyes({ a: { path: '~/p', deploy: { source: 'github', environment: 'Production' }, checks: [{ url: 'https://example.test/' }] } }, '/home/u')).toEqual([
      {
        alias: 'a',
        path: '/home/u/p',
        deploy: { source: 'github', environment: 'Production', timeoutMs: 900_000, pollMs: 15_000 },
        checks: [{ url: 'https://example.test/', expectStatus: 200, timeoutMs: 10_000 }],
        settleMs: 30_000,
        attempts: 3,
        retryDelayMs: 20_000,
      },
    ]);
  });

  it.each([
    ['checks without a deploy block', { a: { path: '/p', checks: [{ url: 'https://example.test/' }] } }, /needs a deploy block/],
    ['an unknown deploy source', { a: { path: '/p', deploy: { source: 'ftp' } } }, /deploy.source must be/],
    ['a poll faster than the floor', { a: { path: '/p', deploy: { source: 'github', environment: 'P', pollMs: 1000 } } }, /pollMs must be a whole number from 5000/],
    ['more than five checks', { a: { path: '/p', deploy: { source: 'github', environment: 'P' }, checks: Array.from({ length: 6 }, () => ({ url: 'https://example.test/' })) } }, /at most 5/],
    ['a URL with a password', { a: { path: '/p', deploy: { source: 'github', environment: 'P' }, checks: [{ url: 'https://u:p@example.test/' }] } }, /user or password/],
    ['a URL that is not http', { a: { path: '/p', deploy: { source: 'url', url: 'file:///etc/passwd' } } }, /http or https/],
    ['an unknown key', { a: { path: '/p', deploy: { source: 'github', environment: 'P' }, browser: true } }, /unknown keys: browser/],
    ['two aliases on one path', { a: { path: '/p', deploy: { source: 'github', environment: 'P' } }, b: { path: '/p/', deploy: { source: 'github', environment: 'P' } } }, /name the same path/],
    ['attempts out of range', { a: { path: '/p', deploy: { source: 'github', environment: 'P' }, attempts: 0 } }, /attempts must be/],
  ])('refuses %s', (_why, raw, msg) => {
    expect(() => parseEyes(raw, '/home/u')).toThrow(msg);
  });

  it('stops the start on a bad eyes entry', async () => {
    const r = rig({ config: { eyes: { site: { path: '/repo' } } } });
    await expect(r.k.start()).rejects.toThrow(/needs a deploy block/);
  });

  it('needs the revert.request grant only when eyes is set', async () => {
    const db = newDb();
    const human = fakeHuman();
    const plain = boot(db, [fakeWorker({}, []), fakeGithub([]), human.plugin], {}, { grants: { 'pipeline-dev': ['merge.request', 'jobs.write'], 'fake-human': ['approval.grant'] } });
    await plain.start();
    await plain.stop();
    const eyed = boot(newDb(), [fakeWorker({}, []), fakeGithub([]), human.plugin], { eyes: EYES }, { grants: { 'pipeline-dev': ['merge.request', 'jobs.write'], 'fake-human': ['approval.grant'] } });
    await expect(eyed.start()).rejects.toThrow(/revert\.request/);
  });
});
