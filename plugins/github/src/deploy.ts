import { existsSync } from 'node:fs';
import type { BuligEvent, PluginContext } from '@bulig/plugin-sdk';
import { clipText } from '@bulig/text';
import type { ExecResult } from './exec.ts';

/**
 * The deploy wait (ADR 0015): after a merge, wait until the repo's host says the merge commit is live in one environment, through the
 * GitHub deployments API. This plugin answers only `source: "github"`. The live-check plugin answers `source: "url"`.
 */

/** One deployment, as `gh api` prints it through the jq filter below. */
export type DeploymentEntry = { id: number; sha: string };
/** The latest status of a deployment. GitHub lists statuses newest first. */
export type DeploymentStatus = { state: string; environment_url?: string | null };

/** What one look at GitHub found. `wait`: nothing to say yet, look again. */
export type DeployLook =
  | { kind: 'done'; deployedSha: string; via: 'exact' | 'later'; environmentUrl?: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'wait'; why: string };

/** Reads that fail this many times in a row (each after its own retries) end the wait as an error. */
export const DEPLOY_READ_FAILS = 3;

const SHA = /^[0-9a-f]{40}$/;
/** How many of the environment's newest deployments are looked at for a later one that contains ours. */
const LATER_WINDOW = 30;

export interface DeployDeps {
  ctx: PluginContext;
  runGh: (cwd: string, args: string[], signal?: AbortSignal) => Promise<ExecResult>;
  again: (call: () => Promise<ExecResult>, signal?: AbortSignal) => Promise<ExecResult>;
  nap: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** The plugin's map of running waits, so a job that ends (or a plugin stop) aborts this one too. */
  waits: Map<string, AbortController>;
}

class ReadError extends Error {}

export function onDeployRequested({ ctx, runGh, again, nap, waits }: DeployDeps) {
  return async (event: BuligEvent): Promise<void> => {
    const p = (event.payload ?? {}) as Record<string, unknown>;
    // Only one plugin answers each request: a url source belongs to live-check.
    if (p.source !== 'github') return;
    const failed = (kind: 'failed' | 'timeout' | 'error', reason: string) => ctx.emit('deploy.failed', { kind, reason }, event.jobId);

    const repoPath = typeof p.repoPath === 'string' ? p.repoPath : '';
    const sha = typeof p.sha === 'string' ? p.sha : '';
    const environment = typeof p.environment === 'string' ? p.environment : '';
    const deadline = typeof p.deadline === 'number' && Number.isFinite(p.deadline) ? p.deadline : NaN;
    const pollMs = typeof p.pollMs === 'number' && Number.isFinite(p.pollMs) ? Math.max(p.pollMs, 1) : NaN;
    if (!repoPath || !existsSync(repoPath)) return failed('error', `deploy request names no repo folder that exists (${JSON.stringify(repoPath)})`);
    if (!SHA.test(sha)) return failed('error', `deploy request sha ${JSON.stringify(sha)} is not a full commit SHA`);
    if (!environment) return failed('error', 'deploy request names no environment');
    if (Number.isNaN(deadline) || Number.isNaN(pollMs)) return failed('error', 'deploy request is missing a numeric deadline or pollMs');

    const wait = new AbortController();
    if (event.jobId) waits.set(event.jobId, wait);
    // The job ended (a /cancel closes the stage and ends the job done), or the plugin is stopping: say nothing. A stop leaves the
    // stage running, so a restart asks again with the same deadline.
    const over = async () => {
      const status = event.jobId ? (await ctx.jobs.get(event.jobId))?.status : undefined;
      return wait.signal.aborted || status === 'cancelled' || status === 'failed' || status === 'done';
    };

    const read = async <T,>(path: string, jq: string): Promise<T> => {
      const r = await again(() => runGh(repoPath, ['api', path, '--jq', jq], wait.signal), wait.signal);
      if (r.code !== 0) throw new ReadError(clipText((r.stderr || r.stdout).trim() || `gh api ${path} failed (exit ${r.code})`, 300));
      try {
        return JSON.parse(r.stdout) as T;
      } catch {
        throw new ReadError(`gh api ${path} printed something that is not JSON`);
      }
    };
    const deployments = async (query: string): Promise<DeploymentEntry[]> => {
      const list = await read<unknown>(`repos/{owner}/{repo}/deployments?${query}`, '[.[] | {id, sha}]');
      if (!Array.isArray(list) || !list.every((d) => d && typeof d === 'object' && Number.isInteger((d as DeploymentEntry).id) && typeof (d as DeploymentEntry).sha === 'string')) {
        throw new ReadError('the deployments list is not in the expected shape');
      }
      // Newest first, whatever order GitHub sends.
      return (list as DeploymentEntry[]).slice().sort((a, b) => b.id - a.id);
    };
    const latestStatus = async (id: number): Promise<DeploymentStatus | undefined> => {
      const list = await read<unknown>(`repos/{owner}/{repo}/deployments/${id}/statuses?per_page=1`, '[.[] | {state, environment_url}]');
      if (!Array.isArray(list) || !list.every((s) => s && typeof s === 'object' && typeof (s as DeploymentStatus).state === 'string')) {
        throw new ReadError(`the statuses of deployment ${id} are not in the expected shape`);
      }
      return (list as DeploymentStatus[])[0];
    };
    const env = encodeURIComponent(environment);

    const look = async (): Promise<DeployLook> => {
      const ours = (await deployments(`sha=${sha}&environment=${env}&per_page=100`)).filter((d) => d.sha === sha);
      const newest = ours[0];
      const state = newest ? await latestStatus(newest.id) : undefined;
      if (state?.state === 'success') return { kind: 'done', deployedSha: sha, via: 'exact', ...(state.environment_url && { environmentUrl: state.environment_url }) };
      if (state?.state === 'failure' || state?.state === 'error') return { kind: 'failed', reason: `the host reported the deploy of ${sha.slice(0, 7)} to ${environment} as ${state.state}` };
      // Ours is still on its way: look again later.
      if (newest && state?.state !== 'inactive') return { kind: 'wait', why: `the deploy of ${sha.slice(0, 7)} is ${state?.state ?? 'not started'}` };
      // Ours never appeared, or was superseded (inactive). The deployment that is live now counts when its commit contains ours.
      const recent = (await deployments(`environment=${env}&per_page=${LATER_WINDOW}`)).filter((d) => d.sha !== sha && SHA.test(d.sha));
      for (const d of recent) {
        const s = await latestStatus(d.id);
        if (s?.state !== 'success') continue;
        const cmp = await read<{ status?: unknown }>(`repos/{owner}/{repo}/compare/${sha}...${d.sha}`, '{status}');
        if (cmp.status === 'ahead' || cmp.status === 'identical') {
          return { kind: 'done', deployedSha: d.sha, via: 'later', ...(s.environment_url && { environmentUrl: s.environment_url }) };
        }
        return { kind: 'wait', why: `the live deploy in ${environment} is ${d.sha.slice(0, 7)}, which does not contain ${sha.slice(0, 7)}` };
      }
      return { kind: 'wait', why: newest ? `the deploy of ${sha.slice(0, 7)} was superseded and no later deploy is live yet` : `no deploy of ${sha.slice(0, 7)} to ${environment} yet` };
    };

    try {
      let fails = 0;
      let lastError = '';
      let why = '';
      for (;;) {
        if (await over()) return;
        try {
          const got = await look();
          fails = 0;
          if (await over()) return;
          if (got.kind === 'done') {
            ctx.emit('deploy.done', { sha, deployedSha: got.deployedSha, via: got.via, ...(got.environmentUrl && { environmentUrl: got.environmentUrl }) }, event.jobId);
            return;
          }
          if (got.kind === 'failed') return failed('failed', got.reason);
          why = got.why;
        } catch (err) {
          if (!(err instanceof ReadError)) throw err;
          if (await over()) return;
          fails++;
          lastError = err.message;
          if (fails >= DEPLOY_READ_FAILS) return failed('error', `could not read the deployments of ${sha.slice(0, 7)} (${fails} times in a row): ${lastError}`);
        }
        // A deadline already past (a restart after it ran out) still gets this one read.
        const left = deadline - Date.now();
        if (left <= 0) {
          return failed('timeout', `no live deploy of ${sha.slice(0, 7)} to ${environment} by the deadline: ${why || `last read failed: ${lastError}`}`);
        }
        await nap(Math.min(pollMs, left), wait.signal);
      }
    } catch (err) {
      if (!(await over().catch(() => false))) failed('error', err instanceof Error ? err.message : String(err));
    } finally {
      if (event.jobId && waits.get(event.jobId) === wait) waits.delete(event.jobId);
    }
  };
}
