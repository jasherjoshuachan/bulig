import { isAbsolute, resolve } from 'node:path';
import { isPackRepo, repoPath } from '@bulig/pipeline-dev';
import { CapabilityDeniedError, UndeclaredEventError, isApprovalStage, type Job, type Plugin, type PluginContext, type Stage } from '@bulig/plugin-sdk';
import { within } from './packs.ts';

// What a pack can do once it is loaded (ADR 0021, Decision 5). The kernel's grants say what a plugin may do, on any job. These say on which:
// the jobs of the repositories in `packRepos`. They stop a mistake. A pack is code in this process, and one that means to can go around them.

/** Bulig's own events a pack may emit. Each has a rule in `judge`. Any other would make a plugin act, or a channel speak, with its own grants. */
export const PACK_EVENTS = ['worktree.requested', 'worktree.cleanup.requested', 'stage.requested', 'channel.post.requested'];
/**
 * The first words of Bulig's own event names. A pack may emit `<its name>.*`, so a pack named "approval" could ask for an approval.
 * A test holds this list against the manifests of every plugin that ships.
 */
export const EVENT_WORDS = [
  'approval', 'cancel', 'channel', 'checks', 'commit', 'deploy', 'job', 'kernel', 'live', 'memory', 'merge', 'monitor', 'output', 'pipeline', 'plugin', 'pr', 'revert', 'stage', 'sync', 'worktree',
];

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** The events in a pack's manifest that it may not emit. */
export const forbiddenEmits = (name: string, emits: readonly string[]): string[] => emits.filter((t) => !PACK_EVENTS.includes(t) && !t.startsWith(`${name}.`));

/**
 * The context a pack gets, and `settled`, which resolves when everything it asked for so far was passed on or refused.
 *
 * Which repo a job is on can take a read. So emits and job writes go through one chain and reach the kernel in the order the pack made them;
 * the chain waits for the call, not for its work. When nothing waits and the job is known, an emit goes straight through. A refusal on a
 * known job is thrown at once, waiting or not. On a job that must be looked up, a refused `emit` is logged with the pack's name, since its
 * caller is gone. The rest of the calls reject.
 */
export function packContext(name: string, emits: readonly string[], ctx: PluginContext, repos: readonly string[], home: string): { ctx: PluginContext; settled: () => Promise<unknown> } {
  const no = (what: string): never => {
    throw new CapabilityDeniedError(`pack "${name}" may not ${what}`);
  };
  // A job's repo and a stage's job and name never change, so what was seen once holds.
  const jobs = new Map<string, string>();
  const stages = new Map<string, { jobId: string; name: string }>();
  const seen = (job: Job): Job => (jobs.set(job.id, job.repo), job);
  const seenStage = (s: Stage): Stage => (stages.set(s.id, { jobId: s.jobId, name: s.name }), s);

  const repoOf = async (id: string): Promise<string> => {
    const job = jobs.has(id) ? undefined : await ctx.jobs.get(id);
    if (job) seen(job);
    return jobs.get(id) ?? no(`act on job ${id}: there is no such job`);
  };
  const assertPackRepo = (repo: string, what: string): void => {
    if (!isPackRepo(repos, repo, home)) no(`${what}: ${repo} is not in pipeline-dev's packRepos`);
  };
  const assertPackJob = async (id: string, what: string): Promise<void> => assertPackRepo(await repoOf(id), `${what} job ${id}`);
  const findStage = async (id: string): Promise<{ jobId: string; name: string }> => {
    // After a restart the pack may hold an id from its own state. Only its own repos are looked through, so any other stage is not found.
    if (!stages.has(id)) for (const j of await ctx.jobs.list()) if (isPackRepo(repos, seen(j).repo, home)) (await ctx.jobs.stages(j.id)).forEach(seenStage);
    return stages.get(id) ?? no(`finish stage ${id}: no job on its repositories has it`);
  };

  /** The rules for one of PACK_EVENTS, once the repo of its job is known. The payload names folders of its own, and those are what gets used. */
  const judge = (type: string, payload: unknown, jobId: string, repo: string): void => {
    assertPackRepo(repo, `emit "${type}" on job ${jobId}`);
    const p = (payload ?? {}) as { repoPath?: unknown; cwd?: unknown };
    if (type.startsWith('worktree.') && (typeof p.repoPath !== 'string' || !isAbsolute(p.repoPath) || repoPath(p.repoPath, home) !== repoPath(repo, home))) no(`emit "${type}" with a repoPath that is not the job's repository`);
    if (type === 'stage.requested' && (typeof p.cwd !== 'string' || !isAbsolute(p.cwd) || !within(repoPath(repo, home), resolve(p.cwd)))) no(`run a stage in a folder outside the job's repository`);
  };

  let order: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  const inTurn = <T>(look: () => Promise<unknown>, act: () => T | Promise<T>): Promise<T> => {
    waiting++;
    // The work goes in an object, so the chain waits for the call and not for what it returns.
    const called = order.then(look).then(() => ({ work: act() })).finally(() => waiting--);
    order = called.catch(() => undefined);
    return called.then((c) => c.work);
  };

  /** Everything about an emit that needs no read. Throws, or gives the payload as it is now and the check that is left, if there is one. */
  const checked = (type: string, payload: unknown, jobId: string | undefined) => {
    if (!emits.includes(type)) throw new UndeclaredEventError(`Plugin "${name}" did not declare emitting "${type}"`);
    if (!PACK_EVENTS.includes(type)) return { payload };
    if (type === 'channel.post.requested') ctx.require('channel.post');
    if (!jobId) return no(`emit "${type}" without a job`);
    // A copy, because the event may leave later than this call: what was checked is what is sent.
    const copy: unknown = structuredClone(payload ?? null);
    if (type === 'stage.requested' && (copy as { mode?: unknown } | null)?.mode !== 'readonly') no('ask for a stage that is not "readonly"');
    return { payload: copy, jobId };
  };
  const send = <T>(type: string, raw: unknown, jobId: string | undefined, pass: (payload: unknown) => T): { now: T } | { later: Promise<T> } => {
    const c = checked(type, raw, jobId);
    const id = c.jobId;
    const known = id === undefined ? undefined : jobs.get(id);
    if (id !== undefined && known !== undefined) judge(type, c.payload, id, known);
    const lookUp = id !== undefined && known === undefined;
    if (waiting === 0 && !lookUp) return { now: pass(c.payload) };
    return { later: inTurn(async () => lookUp && judge(type, c.payload, id, await repoOf(id)), () => pass(c.payload)) };
  };

  return {
    settled: () => order,
    ctx: {
      ...ctx,
      on(pattern, handler) {
        ctx.on(pattern, async (e) => {
          if (e.type === 'job.created') seen(e.payload as Job);
          try {
            await handler(e);
          } finally {
            // So the kernel, when it stops, waits for what this handler asked for too.
            await order;
          }
        });
      },
      emit(type, payload, jobId) {
        const s = send(type, payload, jobId, (p) => ctx.emit(type, p, jobId));
        if ('later' in s) s.later.catch((err: unknown) => ctx.log.error(`pack "${name}": the event "${type}" was not sent: ${msg(err)}`));
      },
      emitCommitted(type, payload, jobId) {
        const s = send(type, payload, jobId, (p) => ctx.emitCommitted(type, p, jobId));
        return 'later' in s ? s.later.then((done) => done) : s.now;
      },
      jobs: {
        create: (input) => inTurn(async () => assertPackRepo(input.repo, 'create a job'), async () => seen(await ctx.jobs.create(input))),
        get: async (id) => {
          const job = await ctx.jobs.get(id);
          return job && seen(job);
        },
        list: async (filter) => (await ctx.jobs.list(filter)).map(seen),
        stages: async (jobId) => (await ctx.jobs.stages(jobId)).map(seenStage),
        setStatus: (id, status) => inTurn(() => assertPackJob(id, `set the status of`), () => ctx.jobs.setStatus(id, status)),
        startStage: (jobId, stage) =>
          inTurn(
            async () => {
              if (isApprovalStage(stage)) no(`open the approval stage "${stage}"`);
              await assertPackJob(jobId, `open a stage on`);
            },
            async () => seenStage(await ctx.jobs.startStage(jobId, stage)),
          ),
        finishStage: (id, status, output) =>
          inTurn(
            async () => {
              const s = await findStage(id);
              if (isApprovalStage(s.name)) no(`close the approval stage "${s.name}"`);
              await assertPackJob(s.jobId, `close a stage of`);
            },
            () => ctx.jobs.finishStage(id, status, output),
          ),
      },
    },
  };
}

/** A pack as the kernel gets it: every call it makes goes through packContext, and an error at start says whose it is. */
export function limitPack(name: string, plugin: Plugin, emits: readonly string[], repos: readonly string[], home: string): Plugin {
  let settled: () => Promise<unknown> = async () => {};
  return {
    manifest: plugin.manifest,
    async register(kernel) {
      const pack = packContext(name, emits, kernel, repos, home);
      settled = pack.settled;
      try {
        await plugin.register(pack.ctx);
      } catch (err) {
        throw new Error(`pack "${name}" did not start: ${msg(err)}`);
      }
    },
    async stop() {
      try {
        await plugin.stop?.();
      } finally {
        await settled();
      }
    },
  };
}
