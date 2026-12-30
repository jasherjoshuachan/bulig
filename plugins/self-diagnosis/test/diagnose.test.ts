import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SqliteStore, createKernel, type Kernel } from '@bulig/core';
import type { Job, Stage } from '@bulig/plugin-sdk';
import { isDraftTitle, jobTitle } from '@bulig/text';
import { DAY_MS, KINDS, createSelfDiagnosisPlugin, jobFor, nameOf, ownSignature, pick, signatureOf, type Kind, type Limits } from '../src/index.ts';

const NOW = Date.parse('2026-06-30T12:00:00.000Z');
const LIMITS: Limits = { minJobs: 3, windowDays: 14, quietDays: 30 };
let n = 0;
const st = (name: string, output: unknown = null, status: Stage['status'] = 'failed'): Stage => ({ id: `s${++n}`, jobId: 'j', name, status, attempt: 1, startedAt: '', endedAt: null, output });
const job = (over: Partial<Job> = {}): Job => {
  const at = new Date(NOW - DAY_MS).toISOString();
  return { id: `${String(++n).padStart(8, '0')}-job`, repo: '/r', title: 'Add a thing', body: '', status: 'failed', createdAt: at, updatedAt: at, ...over };
};
const REJECTED = { stage: 'test', kind: 'rejected' as Kind };
const BUILD_ERROR = { stage: 'build', kind: 'error' as Kind };
const failed = (count: number, signature: ReturnType<typeof signatureOf> = REJECTED, over: Partial<Job> = {}): Array<{ job: Job; signature: ReturnType<typeof signatureOf> }> => Array.from({ length: count }, () => ({ job: job(over), signature }));
const run = (f: ReturnType<typeof failed>, others: Job[] = []) => {
  const hit = pick(f, [...f.map((x) => x.job), ...others], NOW, LIMITS);
  return hit && `${nameOf(hit)} x${hit.jobs.length}`;
};

describe('signatureOf: why a job failed, from a closed list', () => {
  it('a failed hand-over does not hide why the job failed (ADR 0023)', () => {
    expect(nameOf(signatureOf([st('review', { verdict: 'FAIL' }), st('handover', { error: 'no route to host' })])!)).toBe('review:rejected');
  });

  it.each<[string, Stage, string | undefined]>([
    ['a FAIL verdict', st('test', { verdict: 'FAIL', result: 'x' }), 'test:rejected'],
    ['files out of scope', st('docs', { outOfScope: ['a'] }), 'docs:out-of-scope'],
    ['out of scope wins over the verdict beside it', st('test', { outOfScope: ['a'], verdict: 'FAIL' }), 'test:out-of-scope'],
    ['no scope block', st('plan', { scopeError: 'the SCOPE block is empty' }), 'plan:no-scope'],
    ['a sync conflict', st('sync', { error: 'conflict', conflicts: ['a'] }), 'sync:conflict'],
    ['a merge conflict told by GitHub', st('merge', { error: 'GraphQL: Pull Request has merge conflicts' }), 'merge:conflict'],
    ['checks', st('checks', { kind: 'failing', reason: 'Test' }), 'checks:checks'],
    ['checks seen at the merge', st('merge', { error: 'checks failing: Test. Fix the failing check' }), 'merge:checks'],
    ['a timeout', st('build', { error: 'claude timed out after 1200000 ms' }), 'build:timeout'],
    ['a missing program', st('pr', { error: 'gh pr create failed (exit 127): spawn gh ENOENT' }), 'pr:missing-tool'],
    ['any other error', st('build', { error: 'claude exited with code 1' }), 'build:error'],
    ['nothing on record', st('build'), 'build:error'],
    ['a secret a screen stopped is the screen working', st('plan', { error: "refused by the worker's screen: canary in result." }), undefined],
    ['the same at the commit, where the reason has words in front', st('build', { error: "commit failed: refused by the github door's screen: canary in the diff." }), undefined],
    ['a usage limit', st('build', { error: "claude exited with code 1: You've hit your limit, resets 3pm" }), undefined],
    ['a session limit', st('build', { error: "claude exited with code 1: You've hit your session limit" }), undefined],
    ['a spend limit', st('build', { error: "claude exited with code 1: You've hit your monthly spend limit" }), undefined],
    ['no credits left', st('build', { error: "claude exited with code 1: You're out of usage credits" }), undefined],
    ['an empty balance', st('build', { error: 'claude exited with code 1: Credit balance is too low' }), undefined],
    ['the older wording of a session limit', st('build', { error: 'claude exited with code 1: 5-hour limit reached \u2219 resets 3pm' }), undefined],
    ['the model API overloaded', st('build', { error: 'claude exited with code 1: API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' }), undefined],
    ['the model API down', st('review', { error: 'claude exited with code 1: API Error: 500 Internal server error' }), undefined],
    ['the model API not reachable', st('build', { error: 'claude exited with code 1: API Error: Connection error.' }), undefined],
    ['a login that ran out', st('plan', { error: 'claude exited with code 1: OAuth token has expired. Please run /login' }), undefined],
    ['a login the model API refused', st('plan', { error: 'claude exited with code 1: Please run /login \u00b7 API Error: 401 authentication_error' }), undefined],
    ["Bulig's own proxy refusing the run token is a fault", st('build', { error: 'claude exited with code 1: Please run /login \u00b7 API Error: 401 run token refused' }), 'build:error'],
    ['a request the model API refused is a fault', st('build', { error: 'claude exited with code 1: API Error: 400 prompt is too long' }), 'build:error'],
    ['a pull request a person closed, seen at the checks', st('checks', { reason: 'PR #5 was closed without being merged' }), undefined],
    ['a pull request a person closed, seen at the merge', st('merge', { error: 'PR #5 was closed without being merged' }), undefined],
    ["a person's no", st('approve-plan', { deniedBy: 'x' }), undefined],
    ['a stage name that is not one', st('Build it now', { error: 'x' }), undefined],
  ])('%s', (_, stage, want) => {
    const got = signatureOf([st('plan', {}, 'passed'), stage]);
    expect(got && nameOf(got)).toBe(want);
  });

  it('reads the last failed stage, past one cut off by a restart, and nothing when none failed', () => {
    expect(signatureOf([st('test', { verdict: 'FAIL' }), st('build', { interrupted: true, error: 'x' })])).toEqual(REJECTED);
    expect(signatureOf([st('plan', {}, 'passed')])).toBeUndefined();
    expect(signatureOf([])).toBeUndefined();
  });
});

describe('pick: one thing at a time, and only a pattern', () => {
  it('needs enough jobs with the same ending', () => {
    expect(run(failed(2))).toBeUndefined();
    expect(run([...failed(2), ...failed(2, BUILD_ERROR)])).toBeUndefined();
    expect(run(failed(3))).toBe('test:rejected x3');
  });

  it('takes the most common, and by name when two tie', () => {
    expect(run([...failed(3), ...failed(4, BUILD_ERROR)])).toBe('build:error x4');
    expect(run([...failed(3), ...failed(3, BUILD_ERROR)])).toBe('build:error x3');
  });

  it('old failures, test jobs, drafts and jobs with no signature do not count', () => {
    const old = new Date(NOW - 15 * DAY_MS).toISOString();
    const unsigned = failed(3).map((x) => ({ ...x, signature: undefined }));
    for (const f of [failed(3, REJECTED, { updatedAt: old }), failed(3, REJECTED, { title: '[synthetic] smoke' }), failed(3, REJECTED, { title: '[draft] Tidy' }), unsigned]) {
      expect(run([...failed(2), ...f])).toBeUndefined();
    }
  });

  const own = (status: Job['status'], daysAgo: number, signature: { stage: string; kind: Kind } = REJECTED) =>
    job({ ...jobFor({ ...signature, jobs: [job()] }, LIMITS), status, createdAt: new Date(NOW - daysAgo * DAY_MS).toISOString() });

  it('proposes nothing while a job of its own is open, whatever it is about', () => {
    for (const s of ['queued', 'running', 'awaiting_approval'] as const) expect(run(failed(3), [own(s, 200, BUILD_ERROR)])).toBeUndefined();
  });

  it('leaves a signature alone for a while after its job ended, also when a person said no; another signature may go', () => {
    for (const s of ['done', 'failed', 'cancelled'] as const) expect(run(failed(3), [own(s, 29)])).toBeUndefined();
    expect(run(failed(3), [own('cancelled', 31)])).toBe('test:rejected x3');
    expect(run(failed(3), [own('cancelled', 2, BUILD_ERROR)])).toBe('test:rejected x3');
  });
});

describe('jobFor: the job it makes', () => {
  it("is a draft, survives the kernel's title rule, and its signature reads back for every kind", () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      const { title } = jobFor({ stage: 'test', kind, jobs: [job()] }, LIMITS);
      expect(isDraftTitle(title)).toBe(true);
      expect(jobTitle(title)).toBe(title);
      expect(ownSignature({ title })).toBe(`test:${kind}`);
    }
    expect(ownSignature({ title: '[draft] Tidy (test:rejected)' })).toBeUndefined();
  });

  it('carries no title, path or text from the jobs it is about', () => {
    const { title, body } = jobFor({ ...REJECTED, jobs: [job({ repo: '/srv/client-secret', title: 'private title', body: 'private body' }), job({ repo: '/srv/other' })] }, LIMITS);
    for (const p of ['client-secret', 'private', '/srv']) expect(title + body).not.toContain(p);
    expect(body).toContain('2 jobs on 2 repositories');
  });
});

describe('the plugin on a real kernel', () => {
  const kernels: Kernel[] = [];
  const dirs: string[] = [];
  afterEach(async () => {
    for (const k of kernels.splice(0)) await k.stop();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  async function boot(repo?: string) {
    const dir = mkdtempSync(join(tmpdir(), 'bulig-sd-'));
    dirs.push(dir);
    const dbPath = join(dir, 'b.sqlite');
    const store = new SqliteStore(dbPath);
    for (let i = 0; i < 3; i++) {
      const j = await store.createJob({ repo: '/srv/x', title: `Job ${i}` });
      await store.finishStage((await store.startStage(j.id, 'test')).id, 'failed', { verdict: 'FAIL', result: 'x' });
      await store.setJobStatus(j.id, 'failed');
    }
    await store.close();
    const warns: string[] = [];
    let clock = 0;
    const start = async () => {
      const k = createKernel({
        dbPath,
        plugins: [createSelfDiagnosisPlugin({ firstMs: 5, now: () => Date.now() + clock })],
        enabled: ['self-diagnosis'],
        grants: {},
        pluginConfig: { 'self-diagnosis': { repo: repo ?? dir } },
        logger: { debug() {}, info() {}, warn: (m: string) => void warns.push(m), error: (m: string) => void warns.push(m) },
      });
      await k.start();
      kernels.push(k);
      return k;
    };
    return { start, warns, dir, tick: (ms: number) => void (clock += ms) };
  }
  const drafts = async (k: Kernel) => (await k.jobs.list()).filter((j) => isDraftTitle(j.title));

  it('makes one job on the configured repo with no grant at all, and not a second one after a restart days later', async () => {
    const w = await boot();
    const k = await w.start();
    await vi.waitFor(async () => expect(await drafts(k)).toHaveLength(1));
    expect((await drafts(k))[0]).toMatchObject({ repo: w.dir, status: 'queued', title: expect.stringContaining('(test:rejected)') });
    await kernels.splice(0)[0]!.stop();
    w.tick(2 * DAY_MS);
    const again = await w.start();
    await new Promise((r) => setTimeout(r, 100));
    expect(await drafts(again)).toHaveLength(1);
    expect(w.warns).toEqual([]);
  });

  it('a repo folder that is not there: a warning, and no job', async () => {
    const w = await boot('/nonexistent/bulig');
    const k = await w.start();
    await vi.waitFor(() => expect(w.warns.join()).toContain('does not exist here'));
    expect(await drafts(k)).toHaveLength(0);
  });
});
