import { homedir } from 'node:os';
import type { BuligEvent, Job, PluginContext } from '@bulig/plugin-sdk';
import { repoPath } from './eyes.ts';

// Repositories a pack owns (ADR 0021, Decision 3). The dev pipeline leaves every job on them alone.

/** Check the `packRepos` list. Throws, naming the entry, on anything it cannot use. No list: no repository belongs to a pack. */
export function parsePackRepos(raw: unknown, home = homedir()): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('pipeline-dev: packRepos must be a list of folder paths');
  return raw.map((p, i) => {
    // Relative to what, would depend on where serve was started. A path that quietly names another folder hands the pack's jobs to this pipeline.
    if (typeof p !== 'string' || p.length > 1000 || !/^(\/|~\/|~$)/.test(p)) throw new Error(`pipeline-dev: packRepos[${i}] must be a folder path that starts with / or ~/`);
    return repoPath(p, home);
  });
}

/** Does a pack own this repo? Compared on the folder, as `eyes` and `repoInstructions` are. */
export const isPackRepo = (repos: readonly string[], repo: string, home = homedir()): boolean => repos.includes(repoPath(repo, home));

/**
 * The context with every job on a pack's repo taken out of it: an event about one never reaches a handler, and `jobs.get` and `jobs.list`
 * do not show one. register() builds everything on this context, so a handler added later is covered with nothing to remember.
 *
 * Which repo a job is on can take a read, and handlers must still be called in the order the events came. So the look goes through one
 * chain, and the next event waits until this one's handler was called (not until it is done). A job's repo never changes, so one look each.
 */
export function withoutPackJobs(ctx: PluginContext, repos: readonly string[]): PluginContext {
  if (repos.length === 0) return ctx;
  const known = new Map<string, boolean>();
  const note = (job: Job): boolean => {
    const is = isPackRepo(repos, job.repo);
    known.set(job.id, is);
    return is;
  };
  const isPackJob = async (id: string): Promise<boolean> => {
    const was = known.get(id);
    if (was !== undefined) return was;
    // A job nobody could look up goes to the handler, as every event did before there were packs. Held back here, a dev job would wait for
    // ever with nothing said; and a handler reads jobs through this same context, which still hides a pack's.
    const job = await ctx.jobs.get(id).catch(() => ctx.jobs.get(id)).catch(() => undefined);
    return job ? note(job) : false;
  };
  const isPackEvent = async (e: BuligEvent): Promise<boolean> => {
    // The kernel's own event carries the job, so a new job needs no read.
    if (e.type === 'job.created') return note(e.payload as Job);
    // An approval may name its job in the payload only, and the handlers read it there.
    for (const id of [e.jobId, (e.payload as { jobId?: unknown } | null | undefined)?.jobId]) if (typeof id === 'string' && (await isPackJob(id))) return true;
    return false;
  };
  let order: Promise<unknown> = Promise.resolve();
  return {
    ...ctx,
    on(pattern, handler) {
      ctx.on(pattern, async (e) => {
        // The handler's promise goes in an object, so the chain waits for the call and not for the work.
        const called = order.then(async () => ({ work: (await isPackEvent(e)) ? undefined : handler(e) }));
        order = called.catch(() => undefined);
        await (await called).work;
      });
    },
    jobs: {
      ...ctx.jobs,
      async get(id) {
        const job = await ctx.jobs.get(id);
        return job && note(job) ? undefined : job;
      },
      list: async (filter) => (await ctx.jobs.list(filter)).filter((j) => !note(j)),
    },
  };
}
