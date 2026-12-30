import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { isAllowedPeer } from './address.ts';
import { changedPathsSince } from '@bulig/git';
import { definePlugin, type BuligEvent, type Plugin, type PluginContext, type Stage } from '@bulig/plugin-sdk';
import { refusalError, screenLine } from '@bulig/secret-scan';
import { isRequest, type ScreenFn } from '@bulig/worker-claude-code';
import { TokenAuth, type Compare } from './auth.ts';
import { LOCAL_WORKER, parseGatewayConfig, type GatewayConfig } from './config.ts';
import { ClaimRequest, CLAIM_PATH, HEARTBEAT_PATH, HeartbeatRequest, RESULT_PATH, ResultRequest, type Assignment } from './protocol.ts';
import { Scheduler, type Active, type Pending } from './scheduler.ts';
import { noteFor, screenResult } from './screen.ts';
import { applyPatch, diffAgainst, jobFolderPin, resolveBase, revertPatch, sizeText, WorkspaceError } from './workspace.ts';

export { GatewayConfigError, assertBindable, parseGatewayConfig, DEFAULT_PORT, type GatewayConfig } from './config.ts';
export { TokenAuth } from './auth.ts';
export { isAllowedPeer } from './address.ts';
export { Scheduler } from './scheduler.ts';
export * from './protocol.ts';

/**
 * The gateway's HTTP server. Every connection is checked by its source address first (isAllowedPeer): one from anywhere but this machine or the
 * Tailscale tunnel is closed before a byte of it is read, so the token is never even looked at. This is what keeps a machine on the same
 * network segment away from an address on lo such as 198.18.74.1 (deploy/RUNBOOK.md, Known limits).
 */
export function gatewayServer(handler: (req: IncomingMessage, res: ServerResponse) => void, log: { warn(message: string): void }): Server {
  const server = createServer(handler);
  server.on('connection', (socket) => {
    if (isAllowedPeer(socket.remoteAddress)) return;
    log.warn(`worker-gateway: refused a connection from ${socket.remoteAddress ?? 'an unknown address'}: not this machine or the Tailscale tunnel`);
    socket.destroy();
  });
  return server;
}

export interface GatewayOptions {
  /** The comparison used for tokens. Default crypto.timingSafeEqual. A test passes a spy to see that every check goes through it. */
  compare?: Compare;
  /** Environment the worker tokens are read from. Default process.env. */
  env?: Record<string, string | undefined>;
  /** For tests: called after the record has been read in a heartbeat or result check and before the answer is used. Lets a test make the read slow. */
  afterFenceRead?: (stageId: string) => Promise<void> | void;
  /** For tests: called after a worker's changes were applied and before the result is written. Throwing makes the write fail. */
  afterApply?: (stageId: string) => Promise<void> | void;
  /** For tests: called while a stage is being packed for a worker's claim. Lets a test make the packing slow. */
  whilePacking?: (stageId: string) => Promise<void> | void;
  /** For tests: called after a stage was packed and the record read, before it is handed out. Lets a test end the job right there. */
  afterPackRead?: (stageId: string) => Promise<void> | void;
  /** For tests: the most changed files listed on stage.completed. Default MAX_CHANGED_PATHS. */
  changedPathsCap?: number;
  /**
   * The screen run on every result (ADR 0017 point 5). For tests and the red-team control only, never read from config: a screen
   * that throws, or `false` for none, which is what the control that proves the gateway screen is looked at turns off.
   */
  screen?: ScreenFn | false;
}

interface Waiter {
  workerId: string;
  /** How many stages this worker may hold at once: the smaller of what it asked and what the config allows. */
  cap: number;
  projects: Set<string> | undefined;
  res: ServerResponse;
  timer: NodeJS.Timeout;
  done: boolean;
}

const ENDED = new Set(['cancelled', 'failed']);
const DONE_KEEP = 2000;
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The worker endpoint (ADR 0011). The kernel is the only writer; a worker on another machine never sees the database. It asks this
 * plugin for a stage (POST /claim, held open up to claimWaitMs, or until the stage it was picked for is packed), says it is alive
 * (POST /heartbeat), and hands back what Claude did (POST /result). The plugin turns that into the same events the in-process
 * worker emits, so the rest of the pipeline cannot tell the difference.
 *
 * Every heartbeat and result is checked against the record: the stage must still be running, as the same attempt, under the same
 * lease generation, and held by the worker that says so. Anything else gets 409 and changes nothing. A worker that is silent for
 * heartbeatTimeoutMs loses the stage, which is offered again once; a second loss fails the stage.
 *
 * Stages go to the in-process worker first (up to localSlots at once), and to remote workers when it is full.
 */
export function createGateway(options: GatewayOptions = {}): Plugin & { addresses(): { address: string; port: number }[] } {
  let servers: Server[] = [];
  let teardown: (() => Promise<void>) | undefined;

  const plugin = definePlugin({
    manifest: {
      name: 'worker-gateway',
      version: '0.1.0',
      sdk: '1',
      description: 'Lets workers on other machines take stages over HTTP, with a token each, heartbeats and fencing.',
      subscribes: ['stage.requested', 'job.status'],
      emits: ['stage.assigned', 'stage.requested', 'stage.completed', 'stage.failed'],
      needs: ['net.listen', 'git.apply', 'fs.worktree'],
    },

    async register(ctx: PluginContext) {
      ctx.require('net.listen');
      ctx.require('git.apply');
      ctx.require('fs.worktree');
      const cfg = parseGatewayConfig(ctx.config, options.env ?? process.env);
      const auth = new TokenAuth(
        cfg.workers.map((w) => ({ id: w.id, token: w.token })),
        options.compare,
      );
      const workers = new Map(cfg.workers.map((w) => [w.id, w]));
      const sched = new Scheduler();
      const waiters: Waiter[] = [];
      /**
       * Jobs heard to be cancelled or failed, and which (that is final). A stage between the queue and a worker's hands (its record being
       * read, or being packed) is in neither when its job.status event comes, so whoever has it looks here before going on. Only stages on
       * their way need it, so the oldest are let go.
       */
      const endedJobs = new Map<string, string>();
      const noteEnded = (jobId: string, to: string): void => {
        endedJobs.set(jobId, to);
        if (endedJobs.size > DONE_KEEP) endedJobs.delete(endedJobs.keys().next().value!);
      };
      /** Results already accepted, so a worker that did not hear the answer and sends again is told it went through. */
      const accepted = new Map<string, string>();
      let stopped = false;

      // ----- reading the record -----

      const stageRow = async (jobId: string, stageId: string): Promise<Stage | undefined> => (await ctx.jobs.stages(jobId)).find((s) => s.id === stageId);

      /** The stage is the running attempt it was handed out as, under this kernel's lease generation. */
      const stillTheirs = (row: Stage | undefined, a: Active): boolean =>
        row !== undefined && row.status === 'running' && row.attempt === a.pending.attempt && row.claimGeneration === a.generation;

      /**
       * Who holds this stage, if the message is from them and matches the record. Anything else is stale.
       *
       * The record is read with an await, and the watcher can take the stage back while that read is in flight. So every check that
       * depends on the held state is made again after the read, with no await between the last check and the return. With
       * `finish`, the holder is also marked as finishing in that same step, so a loss cannot start between "accepted" and "finishing".
       */
      async function fence(workerId: string, body: { stageId: string; attempt: number; generation?: number | undefined }, opts: { finish?: boolean } = {}): Promise<Active | undefined> {
        const a = sched.held(body.stageId);
        if (!a || a.lost || a.workerId !== workerId || a.pending.attempt !== body.attempt) return undefined;
        if (body.generation !== undefined && body.generation !== a.generation) return undefined;
        if (a.generation !== ctx.generation) return undefined;
        const row = await stageRow(a.pending.jobId, a.pending.key);
        await options.afterFenceRead?.(body.stageId);
        // The stage may have been taken back, or handed on, while the record was being read. The row above may be from before that.
        if (a.lost || sched.held(body.stageId) !== a) return undefined;
        if (!stillTheirs(row, a)) {
          // The record has moved on (the stage was closed, or the job ended). The worker's slot is free again.
          sched.release(a.pending.key);
          return undefined;
        }
        if (opts.finish) {
          if (a.finishing) return undefined;
          a.finishing = true;
        }
        return a;
      }

      // ----- events out -----

      const say = async (type: string, payload: unknown, jobId: string): Promise<boolean> => {
        try {
          await ctx.emitCommitted(type, payload, jobId);
          return true;
        } catch (err) {
          ctx.log.error(`worker-gateway: could not write ${type} for job ${jobId}: ${msg(err)}`);
          return false;
        }
      };
      const failStage = (p: Pending, error: string) => say('stage.failed', { stage: p.stage, error }, p.jobId);

      // ----- scheduling -----

      /**
       * Close the queued stages of a job that ended. Nobody has them, so nobody else will: with every slot taken, or no worker connected,
       * they would stay open, and hold up the clean-up of the job folder, until a worker asked. One whose close cannot be written goes
       * back to the queue, where the next claim tries again (takeLive).
       */
      async function closeQueued(jobId: string): Promise<void> {
        const to = endedJobs.get(jobId);
        if (!to) return;
        for (const p of sched.dropJob(jobId)) if (!(await failStage(p, `the job is ${to}, so the stage did not start`))) sched.requeue(p);
      }

      /** Put a stage in the queue, or back in it. Its job may have ended since its record was read, and that event will not come again. */
      async function enqueue(p: Pending): Promise<void> {
        sched.requeue(p);
        await closeQueued(p.jobId);
      }

      const localFree = () => cfg.localSlots - sched.heldBy(LOCAL_WORKER);

      /** Take the oldest allowed stage that is still worth running. A stage whose job turns out to have ended is closed here, the way the in-process worker closes it. */
      async function takeLive(accept: (p: Pending) => boolean): Promise<Pending | undefined> {
        for (;;) {
          const p = sched.take(accept);
          if (!p) return undefined;
          let job;
          let row: Stage | undefined;
          try {
            job = await ctx.jobs.get(p.jobId);
            row = p.stageId ? await stageRow(p.jobId, p.stageId) : undefined;
          } catch (err) {
            await enqueue(p);
            ctx.log.warn(`worker-gateway: could not read job ${p.jobId}, so its ${p.stage} stage waits: ${msg(err)}`);
            return undefined;
          }
          if (!job || ENDED.has(job.status)) {
            await failStage(p, `the job is ${job?.status ?? 'gone'}, so the stage did not start`);
            continue;
          }
          if (p.stageId && (!row || row.status !== 'running' || row.attempt !== p.attempt)) {
            ctx.log.warn(`worker-gateway: stage ${p.stage} (${p.stageId}) of job ${p.jobId} is not the running attempt any more, so it was not offered`);
            continue;
          }
          return p;
        }
      }

      /** Free the local slot of a stage the record no longer shows as running (it finished, failed, or was taken over). */
      async function reapLocal(): Promise<void> {
        for (const a of sched.allHeld()) {
          if (a.workerId !== LOCAL_WORKER) continue;
          try {
            if (!stillTheirs(await stageRow(a.pending.jobId, a.pending.key), a)) sched.release(a.pending.key);
          } catch {
            // Cannot tell right now. Keep the slot; the next pass looks again.
          }
        }
      }

      async function assignLocal(p: Pending): Promise<void> {
        sched.hold({ workerId: LOCAL_WORKER, pending: p, generation: ctx.generation, lastBeat: Date.now(), applied: false, finishing: false, lost: false });
        if (!(await say('stage.assigned', { ...p.payload, workerId: LOCAL_WORKER }, p.jobId))) {
          sched.release(p.key);
          await enqueue(p);
        }
      }

      /** Reads the job folder and packs what a worker needs to work on it: the base commit and everything on top of it. */
      async function workspaceFor(p: Pending): Promise<Assignment['workspace']> {
        const pin = await jobFolderPin(String(p.payload.cwd));
        const base = await resolveBase(pin, cfg.baseBranch);
        const patch = await diffAgainst(pin, base, cfg.maxPatchBytes);
        return { repo: p.project, base, ...(patch.length > 0 && { patch: patch.toString('base64') }) };
      }

      /**
       * Pack a stage and hand it to the worker whose claim was picked for it. The claim is held open until that is done, however long the
       * packing takes. It used to end with its window (claimWaitMs), and the pack was thrown away: with packing slower than the window,
       * every claim started it again and the stage was never handed out. The worker's own timeout still bounds it (CLIENT_CLAIM_TIMEOUT_MS).
       */
      async function assignRemote(p: Pending, w: Waiter): Promise<void> {
        // The claim may have run out while the record was read: nothing is packed for it.
        if (gone(w)) return enqueue(p);
        clearTimeout(w.timer);
        try {
          await packAndOffer(p, w);
        } finally {
          // Its window is no longer timed, so a claim that got no stage is answered here. The worker asks again.
          reply(w, 204);
        }
      }

      const gone = (w: Waiter): boolean => w.done || w.res.destroyed;

      /** The stage waits for the next claim. Said in the log: packing that always outlasts the worker's patience would otherwise repeat in silence. */
      async function requeueHungUp(p: Pending, w: Waiter): Promise<void> {
        await enqueue(p);
        if (!stopped) ctx.log.warn(`worker-gateway: worker "${w.workerId}" hung up while ${p.stage} (${p.key}) of job ${p.jobId} was being packed, so it waits for the next claim`);
      }

      async function packAndOffer(p: Pending, w: Waiter): Promise<void> {
        let workspace: Assignment['workspace'];
        try {
          workspace = await workspaceFor(p);
          await options.whilePacking?.(p.key);
        } catch (err) {
          await failStage(p, `could not pack the repository for a remote worker: ${msg(err)}`);
          return;
        }
        const row = await stageRow(p.jobId, p.key).catch(() => undefined);
        // The job's status is read too, in case its job.status event has not arrived. A read that fails leaves it to that event.
        const job = await ctx.jobs.get(p.jobId).catch(() => undefined);
        await options.afterPackRead?.(p.key);
        // No await on the path from here to the 200: a job that ends from now on finds the stage held and closes it (job.status below).
        const ended = endedJobs.get(p.jobId) ?? (job && ENDED.has(job.status) ? job.status : undefined);
        if (ended) {
          ctx.log.warn(`worker-gateway: job ${p.jobId} is ${ended}, so ${p.stage} (${p.key}), packed for worker "${w.workerId}", was thrown away`);
          await failStage(p, `the job is ${ended}, so the stage did not start`);
          return;
        }
        if (!row || row.status !== 'running' || row.attempt !== p.attempt || row.claimGeneration === undefined) {
          ctx.log.warn(`worker-gateway: stage ${p.stage} (${p.key}) of job ${p.jobId} closed while it was being packed, so it was not offered`);
          return;
        }
        // The worker may have hung up while it was packed or the record read. A stage must never be held for a worker that is not
        // going to hear about it.
        if (gone(w)) return requeueHungUp(p, w);
        const a: Active = { workerId: w.workerId, pending: p, generation: row.claimGeneration, lastBeat: Date.now(), applied: false, finishing: false, lost: false, base: workspace.base };
        sched.hold(a);
        const assignment: Assignment = {
          jobId: p.jobId,
          stageId: p.key,
          attempt: p.attempt,
          generation: a.generation,
          heartbeatMs: cfg.heartbeatMs,
          heartbeatTimeoutMs: cfg.heartbeatTimeoutMs,
          maxPatchBytes: cfg.maxPatchBytes,
          request: { stage: p.stage, prompt: String(p.payload.prompt), model: String(p.payload.model), mode: p.payload.mode === 'edit' ? 'edit' : 'readonly' },
          workspace,
        };
        reply(w, 200, assignment);
      }

      let pumping = false;
      let again = false;
      /** Hand out whatever can be handed out: the local worker first, then the remote workers that are waiting. One pass at a time. */
      async function pump(): Promise<void> {
        if (pumping) {
          again = true;
          return;
        }
        pumping = true;
        try {
          do {
            again = false;
            if (stopped) return;
            await reapLocal();
            while (localFree() > 0) {
              const p = await takeLive(() => true);
              if (!p) break;
              await assignLocal(p);
            }
            for (const w of [...waiters]) {
              if (w.done || sched.heldBy(w.workerId) >= w.cap) continue;
              const p = await takeLive((q) => q.stageId !== undefined && (w.projects === undefined || w.projects.has(q.project)));
              if (p) await assignRemote(p, w);
            }
          } while (again);
        } catch (err) {
          ctx.log.error(`worker-gateway: scheduling failed: ${msg(err)}`);
        } finally {
          pumping = false;
        }
      }

      // ----- a worker that goes quiet -----

      /** The worker stopped heartbeating. Take the stage back: close its attempt, open the next, and offer it again once. */
      async function lose(a: Active): Promise<void> {
        // A result being taken is not a silent worker: it will be accepted or refused on its own.
        if (a.lost || a.finishing) return;
        a.lost = true;
        sched.release(a.pending.key);
        const p = a.pending;
        ctx.log.warn(`worker-gateway: worker "${a.workerId}" stopped heartbeating on ${p.stage} (${p.key}) of job ${p.jobId}`);
        try {
          const job = await ctx.jobs.get(p.jobId);
          if (!job || ENDED.has(job.status)) {
            await failStage(p, 'the job ended, so this run was stopped');
            return;
          }
          if (p.reoffers >= 1) {
            await failStage(p, `worker "${a.workerId}" went silent mid-stage, after the stage had already been offered a second time, so it was not offered again`);
            return;
          }
          if (!stillTheirs(await stageRow(p.jobId, p.key), a)) return;
          // The job folder is only touched when a result is accepted. If a worker's changes were applied and then could not be taken
          // back (see result), the folder holds work nobody accepted, and the next attempt must not start from it: fail the stage.
          if (a.applied) {
            await failStage(p, `worker "${a.workerId}" was lost after its changes were applied to the job folder and they could not be taken back, so the stage was not offered again`);
            return;
          }
          // Closing the attempt lets go of its claim, so the next attempt can take one.
          await ctx.jobs.finishStage(p.key, 'failed', { interrupted: true, reason: 'worker-lost', error: `worker "${a.workerId}" stopped heartbeating`, workerId: a.workerId });
          const next = await ctx.jobs.startStage(p.jobId, p.stage);
          const ok = await say('stage.requested', { ...p.payload, stageId: next.id, reoffers: p.reoffers + 1 }, p.jobId);
          if (!ok) await ctx.jobs.finishStage(next.id, 'failed', { error: 'could not offer the stage again' }).catch(() => {});
        } catch (err) {
          // The job is left with no running stage; the next start picks it up from the record.
          ctx.log.error(`worker-gateway: could not offer ${p.stage} of job ${p.jobId} again after worker "${a.workerId}" went silent: ${msg(err)}`);
        }
      }

      // ----- events in -----

      ctx.on('stage.requested', async (e: BuligEvent) => {
        const req = e.payload;
        // Behind the gateway nothing else reads stage.requested for the worker, so a malformed one is reported here, as the worker would.
        if (!isRequest(req)) {
          ctx.emit('stage.failed', { stage: 'unknown', error: 'stage.requested payload is missing a field' }, e.jobId);
          return;
        }
        if (!e.jobId || stopped) return;
        let attempt = 0;
        let project: string;
        try {
          const job = await ctx.jobs.get(e.jobId);
          if (!job) return;
          project = job.repo;
          // Asked for after its job ended: nothing will say so again (the event has been, or is from before this start).
          if (ENDED.has(job.status)) noteEnded(job.id, job.status);
          if (req.stageId !== undefined) {
            const row = await stageRow(e.jobId, req.stageId);
            if (!row || row.status !== 'running') {
              ctx.log.warn(`worker-gateway: stage ${req.stage} (${req.stageId}) of job ${e.jobId} is not the running attempt, so it was not queued`);
              return;
            }
            attempt = row.attempt;
          }
        } catch (err) {
          ctx.emit('stage.failed', { stage: req.stage, error: `could not read the job, so the stage did not start: ${msg(err)}` }, e.jobId);
          return;
        }
        const seq = sched.nextSeq();
        const askedBefore = (req as { reoffers?: unknown }).reoffers;
        const reoffers = typeof askedBefore === "number" ? askedBefore : 0;
        await enqueue({ key: req.stageId ?? `${e.jobId}/${req.stage}/${seq}`, stageId: req.stageId, jobId: e.jobId, stage: req.stage, attempt, project, payload: req as unknown as Record<string, unknown>, reoffers, seq });
        void pump();
      });

      ctx.on('job.status', async (e: BuligEvent) => {
        const to = (e.payload as { to?: string } | null)?.to;
        if (!e.jobId || !to || !ENDED.has(to)) return;
        // Before any await: a stage still being packed is not held yet, and must not be handed out when the packing is done.
        noteEnded(e.jobId, to);
        // A remote stage of a job that ended is closed now, the way the in-process worker closes a run it kills. The worker finds out
        // at its next heartbeat (409) and stops its own Claude.
        for (const a of sched.allHeld()) {
          if (a.pending.jobId !== e.jobId || a.workerId === LOCAL_WORKER) continue;
          sched.release(a.pending.key);
          a.lost = true;
          await failStage(a.pending, 'the job ended, so this run was stopped');
        }
        await closeQueued(e.jobId);
        void pump();
      });

      // ----- the endpoint -----

      function reply(w: Waiter, status: number, body?: unknown): void {
        if (w.done) return;
        w.done = true;
        clearTimeout(w.timer);
        const at = waiters.indexOf(w);
        if (at !== -1) waiters.splice(at, 1);
        send(w.res, status, body);
      }

      function send(res: ServerResponse, status: number, body?: unknown): void {
        if (res.destroyed || res.writableEnded) return;
        if (body === undefined) {
          res.writeHead(status, { 'cache-control': 'no-store' }).end();
          return;
        }
        const json = JSON.stringify(body);
        res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json), 'cache-control': 'no-store' }).end(json);
      }

      /** The request body, or undefined (and a 413 sent) when it is larger than `limit`. */
      function readJson(req: IncomingMessage, res: ServerResponse, limit: number): Promise<unknown | undefined> {
        return new Promise((resolve) => {
          const chunks: Buffer[] = [];
          let size = 0;
          let over = false;
          req.on('data', (d: Buffer) => {
            size += d.length;
            if (size > limit) {
              if (!over) {
                over = true;
                send(res, 413, { error: 'too large' });
                req.destroy();
              }
              return;
            }
            chunks.push(d);
          });
          req.on('end', () => {
            if (over) return resolve(undefined);
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              send(res, 400, { error: 'bad json' });
              resolve(undefined);
            }
          });
          req.on('error', () => resolve(undefined));
          req.on('close', () => resolve(undefined));
        });
      }

      const bodyLimit = cfg.maxPatchBytes * 2 + 8 * 1024 * 1024;

      async function claim(workerId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
        const json = await readJson(req, res, 64 * 1024);
        if (json === undefined) return;
        const body = ClaimRequest.safeParse(json);
        if (!body.success) return send(res, 400, { error: 'bad request' });
        // A token speaks for one worker id only.
        if (body.data.workerId !== workerId) return send(res, 401);
        const w = workers.get(workerId)!;
        const cap = Math.min(body.data.slots, w.slots);
        if (waiters.filter((x) => x.workerId === workerId).length >= cap * 2 + 2) return send(res, 429, { error: 'too many open claims' });
        const allowed = w.projects ? new Set(w.projects) : undefined;
        const asked = body.data.projects ? new Set(body.data.projects) : undefined;
        const projects = allowed && asked ? new Set([...asked].filter((x) => allowed.has(x))) : (allowed ?? asked);
        const waiter: Waiter = { workerId, cap, projects, res, done: false, timer: setTimeout(() => reply(waiter, 204), cfg.claimWaitMs) };
        waiter.timer.unref();
        waiters.push(waiter);
        res.on('close', () => {
          if (waiter.done) return;
          waiter.done = true;
          clearTimeout(waiter.timer);
          const at = waiters.indexOf(waiter);
          if (at !== -1) waiters.splice(at, 1);
        });
        void pump();
      }

      async function heartbeat(workerId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
        const json = await readJson(req, res, 16 * 1024);
        if (json === undefined) return;
        const body = HeartbeatRequest.safeParse(json);
        if (!body.success) return send(res, 400, { error: 'bad request' });
        const a = await fence(workerId, body.data);
        if (!a) return send(res, 409, { error: 'stale' });
        a.lastBeat = Date.now();
        send(res, 200, { ok: true });
      }

      /** The paths the job folder has changed since the stage's base, or undefined when they cannot be listed. Never throws: a stage is not failed for want of this list. */
      async function changedPathsOf(a: Active): Promise<{ paths: string[]; cut: boolean } | undefined> {
        try {
          if (!a.base) throw new Error('no base commit was kept for this stage');
          return await changedPathsSince(await jobFolderPin(String(a.pending.payload.cwd)), a.base, options.changedPathsCap === undefined ? {} : { cap: options.changedPathsCap });
        } catch (err) {
          ctx.log.warn(`worker-gateway: could not list the changed files of ${a.pending.stage} (${a.pending.key}), so stage.completed carries none: ${msg(err)}`);
          return undefined;
        }
      }

      async function result(workerId: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
        const json = await readJson(req, res, bodyLimit);
        if (json === undefined) return;
        const body = ResultRequest.safeParse(json);
        if (!body.success) return send(res, 400, { error: 'bad request' });
        const r = body.data;
        // A worker that did not hear the answer sends again. If the first one went through, say so.
        if (accepted.get(r.stageId) === `${workerId}:${r.attempt}`) return send(res, 200, { ok: true, duplicate: true });
        const a = await fence(workerId, r, { finish: true });
        if (!a) return send(res, 409, { error: 'stale' });
        a.lastBeat = Date.now();
        const p = a.pending;
        try {
          // The second screen (ADR 0017 point 5): the whole result and the patch again, before anything is applied or written. What the
          // kernel side holds is the canary marker and the shape rules. The marker refuses the stage; a shape is flagged for the card.
          const found = options.screen === false ? undefined : screenResult(r, options.screen);
          if (found?.refused) {
            ctx.log.warn(`worker-gateway: the screen refused the result of ${p.stage} (${p.key}) from worker "${workerId}": ${screenLine(found)}. Only the refusal note was kept.`);
            await ctx.emitCommitted('stage.failed', { stage: p.stage, error: refusalError(found), screen: found, workerId }, p.jobId);
            finish(a, workerId);
            return send(res, 200, { ok: true });
          }
          const note = noteFor(r, found);
          if (found) ctx.log.warn(`worker-gateway: the screen flagged credential-shaped text in the result of ${p.stage} (${p.key}): ${screenLine(found)}`);
          if (r.outcome === 'completed') {
            // Only an edit stage changes files. A read-only stage that sends changes is wrong or hostile: fail it, and nothing is applied.
            if (r.patch && p.payload.mode !== 'edit') {
              if (!(await failStage(p, `worker "${workerId}" sent changes for a ${p.stage} stage, which may not change files, so they were not applied`))) throw new Error('could not record the failure');
              finish(a, workerId);
              return send(res, 400, { error: 'this stage may not send changes' });
            }
            if (r.patch && !a.applied) {
              let tooBig = false;
              try {
                const patch = Buffer.from(r.patch, 'base64');
                if (patch.length > cfg.maxPatchBytes) {
                  tooBig = true;
                  throw new WorkspaceError(`the changes are larger than ${sizeText(cfg.maxPatchBytes)}`);
                }
                await applyPatch(await jobFolderPin(String(p.payload.cwd)), patch);
                a.applied = true;
                a.appliedPatch = patch;
              } catch (err) {
                if (!(err instanceof WorkspaceError)) throw err;
                // The worker's work cannot be used. That is a failed stage, and the answer to the worker is that it was received.
                if (!(await failStage(p, `the changes from worker "${workerId}" were not applied: ${err.message}`))) throw new Error('could not record the failure');
                finish(a, workerId);
                return send(res, tooBig ? 413 : 200, tooBig ? { error: 'too large' } : { ok: true });
              }
              await options.afterApply?.(r.stageId);
            }
            const o = r.output;
            // The kernel's own list of what the job changed (ADR 0012). It is never read from the worker's output.
            const changed = await changedPathsOf(a);
            await ctx.emitCommitted(
              'stage.completed',
              {
                stage: p.stage,
                ok: true,
                result: o.result ?? '',
                costUsd: o.costUsd,
                sessionId: o.sessionId,
                evidence: o.evidence ?? [],
                ...(o.repoFacts && { repoFacts: o.repoFacts }),
                ...(changed && { changedPaths: changed.paths, ...(changed.cut && { changedPathsCut: true }) }),
                // The worker's flag (ADR 0017): credential-shaped text a person should see on the next card. Cleaned to kinds and places.
                ...(note && { screen: note }),
                workerId,
              },
              p.jobId,
            );
          } else {
            // A refusal by the worker's screen (ADR 0017) carries its note, cleaned to kinds and places; pipeline-dev rebuilds the error from it.
            // The worker's own words are kept only for an ordinary failure. A refusal's text is written here from the note, so nothing a
            // hostile worker put in `error` reaches the event log.
            const error = note?.refused ? refusalError(note) : r.output.error || 'unknown failure';
            await ctx.emitCommitted('stage.failed', { stage: p.stage, error, ...(note && { screen: note }), workerId }, p.jobId);
          }
          finish(a, workerId);
          send(res, 200, { ok: true });
        } catch (err) {
          // Nothing was written, or it could not be confirmed. The worker sends the result again. Changes already applied to the job
          // folder are taken back first: the folder must hold only what was accepted, and the retry applies them again.
          if (a.appliedPatch) {
            try {
              await revertPatch(await jobFolderPin(String(p.payload.cwd)), a.appliedPatch);
              a.applied = false;
              a.appliedPatch = undefined;
            } catch (undo) {
              ctx.log.error(`worker-gateway: could not take back the changes of ${p.stage} (${p.key}) after the result failed: ${msg(undo)}`);
            }
          }
          a.finishing = false;
          ctx.log.error(`worker-gateway: could not take the result of ${p.stage} (${p.key}) from worker "${workerId}": ${msg(err)}`);
          send(res, 500, { error: 'try again' });
        }
      }

      function finish(a: Active, workerId: string): void {
        sched.release(a.pending.key);
        accepted.set(a.pending.key, `${workerId}:${a.pending.attempt}`);
        if (accepted.size > DONE_KEEP) accepted.delete(accepted.keys().next().value!);
        void pump();
      }

      async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
        // Who is asking comes first. Nothing else about the endpoint, not even which paths exist, is told to someone without a token.
        const workerId = auth.authenticate(req.headers.authorization);
        if (!workerId) return send(res, 401);
        const path = (req.url ?? '').split('?')[0];
        if (req.method !== 'POST' || (path !== CLAIM_PATH && path !== HEARTBEAT_PATH && path !== RESULT_PATH)) return send(res, 404);
        if (stopped) return send(res, 503);
        if (path === CLAIM_PATH) return claim(workerId, req, res);
        if (path === HEARTBEAT_PATH) return heartbeat(workerId, req, res);
        return result(workerId, req, res);
      }

      // ----- timers and sockets -----

      const checkMs = Math.max(20, Math.min(1000, Math.floor(cfg.heartbeatTimeoutMs / 6)));
      const watcher = setInterval(() => {
        const now = Date.now();
        for (const a of sched.allHeld()) {
          if (a.workerId !== LOCAL_WORKER && !a.finishing && now - a.lastBeat > cfg.heartbeatTimeoutMs) void lose(a);
        }
      }, checkMs);
      watcher.unref();
      // Wakes the scheduler when a local slot frees up or a stage is waiting; the record is the source of truth for both.
      const ticker = setInterval(() => {
        if (sched.queued > 0 || sched.heldBy(LOCAL_WORKER) > 0) void pump();
      }, 250);
      ticker.unref();

      servers = cfg.listen.map(() =>
        gatewayServer((req, res) => {
          handle(req, res).catch((err: unknown) => {
            ctx.log.error(`worker-gateway: request failed: ${msg(err)}`);
            send(res, 500, { error: 'internal' });
          });
        }, ctx.log),
      );
      try {
        await Promise.all(
          servers.map(
            (server, i) =>
              new Promise<void>((resolve, reject) => {
                server.once('error', reject);
                server.listen({ host: cfg.listen[i]!, port: cfg.port }, () => {
                  server.off('error', reject);
                  resolve();
                });
              }),
          ),
        );
      } catch (err) {
        clearInterval(watcher);
        clearInterval(ticker);
        await Promise.all(servers.map((s) => new Promise<void>((r) => s.close(() => r()))));
        servers = [];
        throw new Error(`worker-gateway: could not listen on ${cfg.listen.join(', ')}:${cfg.port}: ${msg(err)}`);
      }
      for (const s of servers) {
        const at = s.address() as AddressInfo;
        ctx.log.info(`worker-gateway: listening on ${at.address}:${at.port}`);
      }

      teardown = async () => {
        stopped = true;
        clearInterval(watcher);
        clearInterval(ticker);
        for (const w of [...waiters]) reply(w, 204);
        await Promise.all(
          servers.map(
            (s) =>
              new Promise<void>((resolve) => {
                s.close(() => resolve());
                s.closeAllConnections();
              }),
          ),
        );
      };
    },

    async stop() {
      await teardown?.();
      teardown = undefined;
    },
  });

  return Object.assign(plugin, {
    addresses: () => servers.map((s) => s.address() as AddressInfo).filter(Boolean).map((a) => ({ address: a.address, port: a.port })),
  });
}

export type { GatewayConfig as Config };
export default createGateway();
