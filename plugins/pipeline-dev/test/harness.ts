import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import { createKernel, type Kernel, type KernelOptions } from '@bulig/core';
import { definePlugin, type BuligEvent, type Plugin } from '@bulig/plugin-sdk';
import pipeline, { type PipelineConfig } from '../src/index.ts';

const dirs: string[] = [];
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

export const newDb = () => {
  const d = mkdtempSync(join(tmpdir(), 'bulig-pipe-'));
  dirs.push(d);
  return join(d, 'bulig.sqlite');
};

/** What the fake worker says for a stage. A function sees the prompt and the attempt number for that stage. */
export type Reply = string | ((prompt: string, attempt: number) => string | { fail: string } | 'hang');

/** The scope block every plan must end with. The fake worker adds it to a plan reply that has none, unless the reply is wrapped in raw(). */
export const SCOPE_BLOCK = 'SCOPE:\n- src/**\n- README.md';
const RAW_MARK = '\u0000raw';
/** A plan reply to use exactly as written, with no scope block added. */
export const raw = (text: string): string => text + RAW_MARK;
const unwrap = (text: string) => (text.endsWith(RAW_MARK) ? { text: text.slice(0, -RAW_MARK.length), raw: true } : { text, raw: false });

export type Script = Record<string, Reply | Reply[]>;

export interface Sent {
  stage: string;
  /** The stage attempt the request is for (ADR 0010). */
  stageId?: string;
  prompt: string;
  model: string;
  mode: string;
  cwd: string;
  jobId?: string;
}

/** Stands in for worker-claude-code. Every reply gets its own session id. */
export function fakeWorker(script: Script, sent: Sent[]): Plugin {
  const counts: Record<string, number> = {};
  let session = 0;
  return definePlugin({
    manifest: {
      name: 'fake-worker',
      version: '0.1.0',
      sdk: '1',
      description: 'test worker',
      subscribes: ['stage.requested'],
      emits: ['stage.completed', 'stage.failed'],
    },
    register(ctx) {
      ctx.on('stage.requested', (e) => {
        const p = e.payload as Sent;
        sent.push({ ...p, ...(e.jobId && { jobId: e.jobId }) });
        const attempt = (counts[p.stage] = (counts[p.stage] ?? 0) + 1);
        let reply = script[p.stage] ?? 'ok';
        if (Array.isArray(reply)) reply = reply[Math.min(attempt, reply.length) - 1] ?? 'ok';
        let out = typeof reply === 'function' ? reply(p.prompt, attempt) : reply;
        if (out === 'hang') return;
        if (typeof out === 'object') return ctx.emit('stage.failed', { stage: p.stage, error: out.fail }, e.jobId);
        const text = unwrap(out);
        out = text.text;
        if (p.stage === 'plan' && !text.raw && !/SCOPE:/.test(out)) out = `${out}\n\n${SCOPE_BLOCK}`;
        ctx.emit('stage.completed', { stage: p.stage, ok: true, result: out, costUsd: 0.01, sessionId: `s${++session}` }, e.jobId);
      });
    },
  });
}

export interface GithubBehaviour {
  /** The github door's note (ADR 0017 point 5), sent with every commit.done and with pr.opened. As the plugin sends it: whatever shape. */
  commitScreen?: unknown;
  prScreen?: unknown;
  refuseMerge?: (string | undefined)[];
  /** The job folder worktree.ready names, for a test that needs real files in it. Default a path that does not exist. */
  cwd?: string;
  failWorktree?: string;
  failPr?: string;
  failCommit?: string;
  failReset?: string;
  /** The process dies while the worktree is being reset after a restart. */
  hangReset?: boolean;
  /** The process dies while an edit stage's commit is being made. */
  hangCommit?: boolean;
  /** For the Nth commit request (0 based): refuse it because these files are outside the approved scope. */
  outOfScope?: (string[] | undefined)[];
  /** For the Nth commit request: commit, but report these files as outside the scope (scopeMode warn). */
  warnOutOfScope?: (string[] | undefined)[];
  /** The merge can never go through, so the job should fail instead of asking again. */
  failMerge?: string;
  /** The process dies after asking for the merge: no answer ever comes back. */
  hangMerge?: boolean;
  /** For the Nth sync request (0 based): fail it, with conflicts in these files when given. */
  failSync?: ({ error: string; conflicts?: string[] } | undefined)[];
  /** The process dies while the base is being merged in. */
  hangSync?: boolean;
  /** For the Nth checks request (0 based): fail it this way. Otherwise the checks pass. */
  failChecks?: ({ kind: 'failing' | 'pending' | 'nochecks' | 'error'; reason: string; failing?: { name: string; link?: string }[] } | undefined)[];
  /** The process dies while the PR's checks are awaited. */
  hangChecks?: boolean;
  /** How many checks a passing checks request reports. Default 1. */
  checksCount?: number;
  /** How many of those were skipped, sent as given. Default: not sent. */
  checksSkipped?: unknown;
  /** What pr.opened says the reviewed commit changes beyond the approved list, as the real plugin reports it. Default only the warn-mode files; null: no report. */
  scopeCheck?: { outside: string[]; outsideCount: number; allowed: number } | null;
  /** What pr.merged carries besides the number: the merge commit and base, as the real github plugin adds them (ADR 0015). */
  merged?: { mergeSha?: string; base?: string };
}

/** The event types the fake github answers, and the ones it says. */
export const FAKE_GITHUB_SUBSCRIBES = ['worktree.requested', 'worktree.reset.requested', 'worktree.cleanup.requested', 'commit.requested', 'sync.requested', 'pr.requested', 'checks.requested', 'merge.requested'];
export const FAKE_GITHUB_EMITS = ['worktree.ready', 'worktree.failed', 'worktree.reset.done', 'worktree.reset.failed', 'worktree.cleaned', 'commit.done', 'commit.failed', 'sync.done', 'sync.failed', 'pr.opened', 'pr.failed', 'checks.passed', 'checks.failed', 'pr.merged', 'merge.refused', 'merge.failed'];

/** Stands in for the github plugin. */
export function fakeGithub(sent: { type: string; payload: unknown }[], b: GithubBehaviour = {}): Plugin {
  let merges = 0;
  let commits = 0;
  let syncs = 0;
  let checks = 0;
  let prs = 0;
  // Files committed in warn mode. As the real plugin, the default report holds them while the PR does.
  const warned = new Set<string>();
  return definePlugin({
    manifest: {
      name: 'fake-github',
      version: '0.1.0',
      sdk: '1',
      description: 'test github',
      subscribes: FAKE_GITHUB_SUBSCRIBES,
      emits: FAKE_GITHUB_EMITS,
    },
    register(ctx) {
      ctx.on('worktree.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.failWorktree) return ctx.emit('worktree.failed', { error: b.failWorktree }, e.jobId);
        const p = e.payload as { branch: string };
        ctx.emit('worktree.ready', { cwd: b.cwd ?? `/fake/wt/${e.jobId}`, branch: p.branch }, e.jobId);
      });
      ctx.on('worktree.cleanup.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        ctx.emit('worktree.cleaned', e.payload, e.jobId);
      });
      ctx.on('worktree.reset.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.hangReset) return;
        if (b.failReset) return ctx.emit('worktree.reset.failed', { error: b.failReset }, e.jobId);
        ctx.emit('worktree.reset.done', e.payload, e.jobId);
      });
      ctx.on('commit.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.hangCommit) return;
        if (b.failCommit) return ctx.emit('commit.failed', { error: b.failCommit }, e.jobId);
        const n = commits++;
        const bad = b.outOfScope?.[n];
        if (bad?.length) return ctx.emit('commit.failed', { error: `files outside the approved scope: ${bad.join(', ')}`, outOfScope: bad }, e.jobId);
        const warn = b.warnOutOfScope?.[n];
        for (const f of warn ?? []) warned.add(f);
        ctx.emit('commit.done', { sha: `c0ffee${n + 1}`, base: 'ba5e000', ...(warn?.length && { outOfScope: warn }), ...(b.commitScreen !== undefined && { screen: b.commitScreen }) }, e.jobId);
      });
      ctx.on('sync.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.hangSync) return;
        const bad = b.failSync?.[syncs++];
        if (bad) return ctx.emit('sync.failed', bad, e.jobId);
        ctx.emit('sync.done', { merged: false, base: 'ba5e000' }, e.jobId);
      });
      ctx.on('pr.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.failPr) return ctx.emit('pr.failed', { error: b.failPr }, e.jobId);
        // The first PR has head abc1234. A second request (after a rebuild) pushes to the same PR, which then has a new head.
        const n = prs++;
        ctx.emit('pr.opened', { url: 'https://example.test/pull/1', number: 1, headSha: n === 0 ? 'abc1234' : `abc1234-${n + 1}`, ...((e.payload as { draft?: unknown }).draft === true && { draft: true }), ...(b.prScreen !== undefined && { screen: b.prScreen }), ...(b.scopeCheck !== null && { scopeCheck: b.scopeCheck ?? { outside: [...warned], outsideCount: warned.size, allowed: 0 } }) }, e.jobId);
      });
      ctx.on('checks.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.hangChecks) return;
        const bad = b.failChecks?.[checks++];
        if (bad) return ctx.emit('checks.failed', bad, e.jobId);
        ctx.emit('checks.passed', { count: b.checksCount ?? 1, ...(b.checksSkipped !== undefined && { skipped: b.checksSkipped }) }, e.jobId);
      });
      ctx.on('merge.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        if (b.hangMerge) return;
        if (b.failMerge) return ctx.emit('merge.failed', { reason: b.failMerge }, e.jobId);
        const refusal = b.refuseMerge?.[merges++];
        if (refusal) return ctx.emit('merge.refused', { reason: refusal }, e.jobId);
        ctx.emit('pr.merged', { number: 1, ...b.merged }, e.jobId);
      });
    },
  });
}

/** Lets a test play the human: grant, deny. */
export function fakeHuman() {
  let granted: (jobId: string, kind: string, stageId?: string) => void = () => {};
  let denied: (jobId: string, stageId?: string) => void = () => {};
  const requests: BuligEvent[] = [];
  const plugin = definePlugin({
    manifest: {
      name: 'fake-human',
      version: '0.1.0',
      sdk: '1',
      description: 'test channel',
      subscribes: ['approval.requested'],
      emits: ['approval.granted', 'approval.denied'],
      needs: ['approval.grant'],
    },
    register(ctx) {
      ctx.on('approval.requested', (e) => void requests.push(e));
      granted = (jobId, kind, stageId) => ctx.emit('approval.granted', { jobId, kind, ...(stageId !== undefined && { stageId }) }, jobId);
      denied = (jobId, stageId) => ctx.emit('approval.denied', { jobId, ...(stageId !== undefined && { stageId }) }, jobId);
    },
  });
  /** The stage id of the newest question for a job (of one kind, when given): what a person answering the card in front of them sends. */
  const latest = (jobId: string, kind?: string): string | undefined => {
    const p = requests.filter((e) => e.jobId === jobId && (!kind || (e.payload as { kind?: string }).kind === kind)).at(-1)?.payload as { stageId?: string } | undefined;
    return p?.stageId;
  };
  // `stage` undefined: answer the newest card. A string: answer that stage (an old card). null: name no stage (a card from before stage ids).
  return {
    plugin,
    requests,
    grant: (j: string, k: string, stage?: string | null) => granted(j, k, stage === undefined ? latest(j, k) : (stage ?? undefined)),
    deny: (j: string, stage?: string | null) => denied(j, stage === undefined ? latest(j) : (stage ?? undefined)),
  };
}

export const logger = { debug() {}, info() {}, warn() {}, error() {} };

export function boot(dbPath: string, plugins: Plugin[], config: PipelineConfig = {}, kernelExtra: Partial<KernelOptions> = {}) {
  const k = createKernel({
    dbPath,
    plugins: [pipeline, ...plugins],
    enabled: ['pipeline-dev', ...plugins.map((p) => p.manifest.name)],
    grants: { 'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request'], 'fake-human': ['approval.grant'] },
    pluginConfig: { 'pipeline-dev': config as Record<string, unknown> },
    logger,
    ...kernelExtra,
  });
  kernels.push(k);
  return k;
}

/** The id of the approval stage open now for a job, read from the store: what a person sees when they look again. */
export const openApproval = async (k: Kernel, jobId: string): Promise<string | undefined> => (await k.jobs.stages(jobId)).find((s) => s.name.startsWith('approve-') && s.status === 'running')?.id;

export const types = async (k: Kernel, jobId: string) => (await k.history(jobId)).map((e) => e.type);
export const stageNames = async (k: Kernel, jobId: string) => (await k.jobs.stages(jobId)).map((s) => `${s.name}:${s.status}`);

/**
 * Wait until every handler has finished. Plugin job calls are async, so the pipeline needs a few ticks to come to rest after a trigger.
 * `bus.idle()` returns without a word when its time is up (10 s by default), which on a busy machine left a test looking at a job that was
 * still moving. So this waits far longer than the work takes, and says so if even that was not enough.
 */
export async function settle(k: Kernel, ms = 50_000): Promise<void> {
  const began = performance.now();
  await k.bus.idle(ms);
  // The timer inside idle() can fire a moment before this clock says so, hence the small margin.
  if (performance.now() - began >= ms - 5) throw new Error(`the kernel was still working after ${ms} ms, so the test cannot look at the result yet`);
}

/** How the fake Eyes answer each request after a merge (ADR 0015). 'hang' never answers, as a process that died would. */
export interface EyesBehaviour {
  deploy?: ({ kind: 'failed' | 'timeout' | 'error'; reason: string } | 'hang' | undefined)[];
  live?: ({ kind: 'failing' | 'error'; reason: string } | 'hang' | undefined)[];
  revert?: ({ error: string; conflicts?: string[] } | 'hang' | undefined)[];
}

/** Stands in for the github plugin's deploy wait and revert, and for live-check. Every request lands in `sent`. */
export function fakeEyes(sent: { type: string; payload: unknown }[], b: EyesBehaviour = {}): Plugin {
  const n = { deploy: 0, live: 0, revert: 0 };
  return definePlugin({
    manifest: {
      name: 'fake-eyes',
      version: '0.1.0',
      sdk: '1',
      description: 'test eyes',
      subscribes: ['deploy.requested', 'live.requested', 'revert.requested'],
      emits: ['deploy.done', 'deploy.failed', 'live.passed', 'live.failed', 'revert.opened', 'revert.failed'],
    },
    register(ctx) {
      ctx.on('deploy.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        const how = b.deploy?.[n.deploy++];
        if (how === 'hang') return;
        if (how) return ctx.emit('deploy.failed', how, e.jobId);
        const sha = (e.payload as { sha: string }).sha;
        ctx.emit('deploy.done', { sha, deployedSha: sha, via: 'exact', environmentUrl: 'https://example.test' }, e.jobId);
      });
      ctx.on('live.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        const how = b.live?.[n.live++];
        if (how === 'hang') return;
        const urls = ((e.payload as { checks: { url: string }[] }).checks ?? []).map((c) => c.url);
        if (how) return ctx.emit('live.failed', { ...how, results: urls.map((url) => ({ url, status: 500, error: 'answered 500, expected 200' })) }, e.jobId);
        ctx.emit('live.passed', { results: urls.map((url) => ({ url, status: 200, ms: 5 })) }, e.jobId);
      });
      ctx.on('revert.requested', (e) => {
        sent.push({ type: e.type, payload: e.payload });
        const how = b.revert?.[n.revert++];
        if (how === 'hang') return;
        if (how) return ctx.emit('revert.failed', how, e.jobId);
        ctx.emit('revert.opened', { url: 'https://example.test/pull/2', number: 2, headSha: 'b'.repeat(40) }, e.jobId);
      });
    },
  });
}
