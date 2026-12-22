import { definePlugin, type BuligEvent, type Job, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { findSecrets } from '@bulig/secret-scan';
import { fingerprint, parseConfig, parseReflections, type Check, type ErrorCheck, type IdleCheck } from './config.ts';
import { startDaily, type Daily } from './daily.ts';
import { probe, type FetchFn, type Finding, type MonitorState } from './http.ts';
import {
  LOOP_RUN,
  MAX_LOOP_REPOS,
  MAX_STALE_LISTED,
  STALE_AFTER_MS,
  lastHeard,
  looksLikeOneTask,
  loopSummary,
  nextRun,
  parseRun,
  quietHours,
  repoAlias,
  repoKey,
  staleSummary,
  type LoopRun,
  type StaleJob,
} from './reflections.ts';

export { parseConfig, parseReflections, refuseUrl, fingerprint, MAX_CHECKS, HTTP_EVERY_MIN, WATCH_EVERY_MIN, HTTP_TIMEOUT_MS } from './config.ts';
export type { Check, HttpCheck, IdleCheck, ErrorCheck, Reflections } from './config.ts';
export { probe, MAX_BODY_BYTES, type FetchFn, type Finding, type MonitorState } from './http.ts';
export { DAY_MS, DAILY_CHECK_MS, DAILY_FIRST_MS, startDaily } from './daily.ts';
export * from './reflections.ts';

/** Most jobs whose last-seen time is kept. A new job past this drops the one seen longest ago. */
export const MAX_SEEN = 1000;
/** Most `stage.failed` times kept for the error checks. */
export const MAX_FAILS = 1000;
/** Most job ids an idle detail names; the rest are counted. */
const MAX_NAMED = 5;
const MIN_MS = 60_000;
/**
 * Statuses of a job that is still going. A seen time for a job in none of these is dropped. The idle check needs only `running`;
 * the stale-job sweep reads `running` and `awaiting_approval`.
 */
const LIVE_STATUSES = ['queued', 'running', 'awaiting_approval'] as const;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;

const CHECK_KEY = 'check:';
const SEEN_KEY = 'seen:';
const FAILS_KEY = 'fails';
const LOOP_KEY = 'loop:';
const REFLECTED_KEY = 'reflected';

/** What the plugin keeps per check: the state last reported, and which version of the check found it. */
interface Stored {
  state: MonitorState;
  fp: string;
}
/**
 * A job's last-seen time, and the status it last moved to when known. `at` is what the idle check reads: on a restart it is stamped
 * with the restart time, a fresh grace period. `heard` is when an event for the job last arrived, and is kept as it was across a
 * restart, so the stale sweep's 24 hours are not started again by every restart.
 */
interface Seen {
  at: number;
  status?: string;
  heard?: number;
}

const isStored = (v: unknown): v is Stored =>
  !!v && typeof v === 'object' && ['ok', 'alert', 'unknown'].includes((v as Stored).state) && typeof (v as Stored).fp === 'string';
const isSeen = (v: unknown): v is Seen =>
  !!v && typeof v === 'object' && Number.isFinite((v as Seen).at) && ((v as Seen).heard === undefined || Number.isFinite((v as Seen).heard));

/** `detail` as it may leave the plugin: unchanged, or withheld with the kinds only when anything in it looks like a credential. */
export function screenDetail(detail: string): string {
  const kinds = findSecrets(detail);
  return kinds.length ? `detail withheld: it looked like a credential (${kinds.join(', ')})` : detail;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/**
 * The monitor plugin (ADR 0016, step 5). Runs the checks in its config on its own timers, with no model:
 *
 *   http   GET a URL every `everyMin` (default 15) minutes: the status, and the expected text in the first 256 KB
 *   idle   a job `running` with no `job.status` or `stage.*` event for `afterMin` minutes
 *   error  `failures` or more `stage.failed` events in the last `windowMin` minutes
 *
 * Each check's last state (`ok`, `alert` or `unknown`) is kept in `ctx.state`, and `monitor.changed { name, from, to, detail }`
 * is emitted only when it changes. A check that cannot run is `unknown`, said once, never `alert`. It never acts on what it finds.
 *
 * Once a day (ADR 0016, point 8, step 6) it also reflects, unless `reflections` turns a part off:
 *
 *   stale jobs     jobs `running` or `awaiting_approval` with no event for 24 hours -> monitor.stale { count, jobs, summary }
 *   failure loops  three failed jobs in a row on one repo with similar task titles  -> monitor.loop { repo, jobs, streak, summary }
 *
 * Both list and never act. `firstReflectMs` is the wait before the first daily look (default one minute), for tests.
 */
export function createMonitorPlugin(options: { now?: () => number; fetch?: FetchFn; firstReflectMs?: number } = {}): Plugin {
  const now = options.now ?? (() => Date.now());
  // Looked up at call time, not kept from load, so a test harness that swaps fetch sees the call.
  const fetchFn: FetchFn = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const timers = new Map<string, NodeJS.Timeout>();
  const inflight = new Set<AbortController>();
  let daily: Daily | undefined;
  let stopped = false;

  return definePlugin({
    manifest: {
      name: 'monitor',
      version: '0.1.0',
      sdk: '1',
      description: 'Runs HTTP, idle-job and failed-stage checks on its own timer and reports only when a check changes state.',
      subscribes: ['job.status', 'stage.*'],
      emits: ['monitor.changed', 'monitor.stale', 'monitor.loop'],
      needs: ['net.http'],
    },
    stop() {
      stopped = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      daily?.stop();
      daily = undefined;
      for (const c of inflight) c.abort();
      inflight.clear();
    },
    async register(ctx: PluginContext) {
      const checks = parseConfig(ctx.config);
      const reflections = parseReflections(ctx.config);
      if (checks.some((c) => c.type === 'http')) ctx.require('net.http');
      // A second register() without a stop() in between must not leave the first one's timers running.
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      daily?.stop();
      stopped = false;
      const fps = new Map(checks.map((c) => [c.name, fingerprint(c)]));
      const tracksJobs = checks.some((c) => c.type === 'idle') || reflections.staleJobs;
      const tracksFails = checks.some((c) => c.type === 'error');
      const failWindowMs = Math.max(0, ...checks.map((c) => (c.type === 'error' ? c.windowMin * MIN_MS : 0)));
      const last = new Map<string, Stored>();
      const seen = new Map<string, Seen>();
      const loops = new Map<string, LoopRun>();
      let fails: number[] = [];

      // State writes go one at a time, in order. A write that fails is logged; the copy in memory still holds, so nothing repeats.
      // After stop() nothing more is written: a run or an event handler already past its own check ends without touching state.
      let chain: Promise<unknown> = Promise.resolve();
      const persist = (what: string, fn: () => Promise<unknown>): Promise<unknown> => {
        if (stopped) return chain;
        chain = chain.then(fn).catch((err: unknown) => ctx.log.warn(`monitor: could not save ${what}: ${err instanceof Error ? err.message : String(err)}`));
        return chain;
      };

      // ----- what was saved before a restart -----
      try {
        for (const { key, value } of await ctx.state.list(CHECK_KEY)) {
          const name = key.slice(CHECK_KEY.length);
          if (fps.has(name) && isStored(value)) last.set(name, value);
          else await ctx.state.delete(key); // a check no longer in the config
        }
        // A restored seen time is stamped now: events that arrived while the plugin was down were missed, so the old time would
        // call a busy job quiet. Each job gets a fresh grace period; one that ended is dropped at the first idle run.
        const restartedAt = now();
        for (const { key, value } of await ctx.state.list(SEEN_KEY)) {
          if (tracksJobs && isSeen(value) && seen.size < MAX_SEEN) seen.set(key.slice(SEEN_KEY.length), { ...value, at: restartedAt, heard: value.heard ?? value.at });
          else await ctx.state.delete(key);
        }
        for (const { key, value } of await ctx.state.list(LOOP_KEY)) {
          const run = reflections.failureLoops ? parseRun(value) : undefined;
          if (run && loops.size < MAX_LOOP_REPOS) loops.set(key.slice(LOOP_KEY.length), run);
          else await ctx.state.delete(key);
        }
        const saved = await ctx.state.get<unknown>(FAILS_KEY);
        if (tracksFails && Array.isArray(saved)) fails = saved.filter((t): t is number => Number.isFinite(t)).slice(-MAX_FAILS);
        else if (saved !== undefined) await ctx.state.delete(FAILS_KEY);
      } catch (err) {
        ctx.log.warn(`monitor: could not read its saved state, so it starts fresh: ${err instanceof Error ? err.message : String(err)}`);
      }

      // ----- last-seen times, from events (plugins cannot read the event log) -----
      const forget = (jobId: string) => {
        if (seen.delete(jobId)) void persist('a seen time', () => ctx.state.delete(SEEN_KEY + jobId));
      };
      /** Note a job as seen now. `event` is false when the job was found in the job list, not heard from, so `heard` stays as it was. */
      const touch = (jobId: string, status?: string, event = true): Promise<unknown> => {
        const prev = seen.get(jobId);
        if (!prev && seen.size >= MAX_SEEN) {
          let oldest: string | undefined;
          for (const [id, s] of seen) if (oldest === undefined || s.at < seen.get(oldest)!.at) oldest = id;
          if (oldest !== undefined) forget(oldest);
        }
        const t = now();
        const kept = status ?? prev?.status;
        const heard = event ? t : prev?.heard;
        const next: Seen = { at: t, ...(kept !== undefined && { status: kept }), ...(heard !== undefined && { heard }) };
        seen.set(jobId, next);
        return persist('a seen time', () => ctx.state.set(SEEN_KEY + jobId, next));
      };

      // ----- each repo's run of failed jobs, for the failure-loop detector -----
      async function noteOutcome(jobId: string, ok: boolean): Promise<void> {
        let job: Job | undefined;
        try {
          job = await ctx.jobs.get(jobId);
        } catch {
          return ctx.log.warn(`monitor: job ${jobId.slice(0, 8)} could not be read, so its end is not counted for the failure-loop detector`);
        }
        if (!job || stopped) return;
        const key = repoKey(job.repo);
        const prev = loops.get(key);
        const next = nextRun(prev, jobId, ok, prev?.alias ?? repoAlias(job.repo), now());
        if (!next) {
          if (loops.delete(key)) await persist('a run of failed jobs', () => ctx.state.delete(LOOP_KEY + key));
          return;
        }
        if (next === prev) return;
        if (!prev && loops.size >= MAX_LOOP_REPOS) {
          let oldest: string | undefined;
          for (const [k, r] of loops) if (oldest === undefined || r.at < loops.get(oldest)!.at) oldest = k;
          if (oldest !== undefined) {
            loops.delete(oldest);
            void persist('a run of failed jobs', () => ctx.state.delete(LOOP_KEY + oldest));
          }
        }
        loops.set(key, next);
        await persist('a run of failed jobs', () => ctx.state.set(LOOP_KEY + key, next));
      }

      ctx.on('job.status', async (e: BuligEvent) => {
        if (stopped || !e.jobId || !JOB_ID.test(e.jobId)) return;
        const to = (e.payload as { to?: unknown } | null)?.to;
        // A cancelled job neither breaks nor extends a run of failures: a person stopped it, it did not pass or fail.
        if (reflections.failureLoops && (to === 'done' || to === 'failed')) await noteOutcome(e.jobId, to === 'done');
        if (!tracksJobs) return;
        if (typeof to === 'string' && TERMINAL.has(to)) return forget(e.jobId);
        await touch(e.jobId, typeof to === 'string' ? to : undefined);
      });

      ctx.on('stage.*', async (e: BuligEvent) => {
        if (tracksFails && e.type === 'stage.failed') {
          const t = now();
          fails = fails.filter((x) => x > t - failWindowMs);
          fails.push(t);
          if (fails.length > MAX_FAILS) fails = fails.slice(-MAX_FAILS);
          const copy = [...fails];
          await persist('the failed-stage times', () => ctx.state.set(FAILS_KEY, copy));
        }
        if (tracksJobs && e.jobId && JOB_ID.test(e.jobId)) await touch(e.jobId);
      });

      // ----- the checks -----

      /** The jobs still going, with the seen times of jobs that ended (or are gone) dropped. Undefined when the list cannot be read. */
      async function liveJobs(): Promise<Job[] | undefined> {
        let live: Job[];
        try {
          live = (await Promise.all(LIVE_STATUSES.map((status) => ctx.jobs.list({ status })))).flat();
        } catch {
          return undefined;
        }
        if (stopped) return undefined;
        const liveIds = new Set(live.map((j) => j.id));
        for (const id of [...seen.keys()]) if (!liveIds.has(id)) forget(id);
        return live;
      }

      async function idle(check: IdleCheck): Promise<Finding | undefined> {
        const live = await liveJobs();
        if (!live) return stopped ? undefined : { state: 'unknown', detail: 'could not run: the job list could not be read' };
        const t = now();
        const quiet: string[] = [];
        for (const job of live) {
          if (job.status !== 'running' || !JOB_ID.test(job.id)) continue;
          // A running job never seen (it started before this plugin did) is counted from now, not from an old record.
          if (!seen.has(job.id)) await touch(job.id, 'running', false);
          const s = seen.get(job.id);
          if (s && t - s.at >= check.afterMin * MIN_MS) quiet.push(job.id);
        }
        if (quiet.length === 0) return { state: 'ok', detail: `no running job quiet for ${check.afterMin} min` };
        const named = quiet.slice(0, MAX_NAMED).map((id) => id.slice(0, 8)).join(', ');
        const more = quiet.length > MAX_NAMED ? ` and ${quiet.length - MAX_NAMED} more` : '';
        return { state: 'alert', detail: `${plural(quiet.length, 'running job')} quiet for ${check.afterMin} min or more: ${named}${more}` };
      }

      function errors(check: ErrorCheck): Finding {
        const since = now() - check.windowMin * MIN_MS;
        const n = fails.filter((x) => x > since).length;
        return { state: n >= check.failures ? 'alert' : 'ok', detail: `${plural(n, 'failed stage')} in the last ${check.windowMin} min (alert at ${check.failures})` };
      }

      async function evaluate(check: Check): Promise<Finding | undefined> {
        if (check.type === 'idle') return idle(check);
        if (check.type === 'error') return errors(check);
        const c = new AbortController();
        inflight.add(c);
        try {
          return await probe(check, fetchFn, c.signal);
        } finally {
          inflight.delete(c);
        }
      }

      /** Keep the new state and say so, only when it differs from the last. A check's first state is said only when it is not ok. */
      async function record(check: Check, found: Finding): Promise<void> {
        const fp = fps.get(check.name)!;
        const prev = last.get(check.name);
        const from = prev && prev.fp === fp ? prev.state : 'new';
        if (from === found.state) return;
        const next: Stored = { state: found.state, fp };
        last.set(check.name, next);
        if (!(from === 'new' && found.state === 'ok')) {
          ctx.emit('monitor.changed', { name: check.name, from, to: found.state, detail: screenDetail(found.detail) });
        }
        await persist(`the state of check "${check.name}"`, () => ctx.state.set(CHECK_KEY + check.name, next));
      }

      // One timer per check, set again only after a run ends, so two runs of one check never overlap.
      const running = new Set<string>();
      const schedule = (check: Check, ms: number) => {
        if (stopped) return;
        timers.set(
          check.name,
          setTimeout(() => {
            timers.delete(check.name);
            void runOnce(check);
          }, ms),
        );
      };
      async function runOnce(check: Check): Promise<void> {
        if (stopped || running.has(check.name)) return;
        running.add(check.name);
        try {
          const found = await evaluate(check).catch((): Finding => ({ state: 'unknown', detail: 'could not run' }));
          if (found && !stopped) await record(check, found);
        } catch (err) {
          ctx.log.warn(`monitor: check "${check.name}" could not report: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          running.delete(check.name);
          schedule(check, check.everyMin * MIN_MS);
        }
      }

      for (const check of checks) schedule(check, 0);

      // ----- reflections, once a day -----

      /** Jobs `running` or `awaiting_approval` not heard from for 24 hours: listed, never cancelled. */
      async function sweepStale(): Promise<void> {
        const live = await liveJobs();
        if (!live) {
          if (!stopped) ctx.log.warn('monitor: the stale-job sweep could not read the job list, so it reports nothing today');
          return;
        }
        const t = now();
        const stale: StaleJob[] = [];
        for (const job of live) {
          if ((job.status !== 'running' && job.status !== 'awaiting_approval') || !JOB_ID.test(job.id)) continue;
          if (!seen.has(job.id)) await touch(job.id, job.status, false);
          const quiet = t - lastHeard(seen.get(job.id), job.updatedAt, t);
          if (quiet >= STALE_AFTER_MS) stale.push({ id: job.id, status: job.status, quietHours: quietHours(quiet) });
        }
        if (!stale.length || stopped) return;
        stale.sort((a, b) => b.quietHours - a.quietHours || a.id.localeCompare(b.id));
        ctx.emit('monitor.stale', { count: stale.length, jobs: stale.slice(0, MAX_STALE_LISTED), summary: screenDetail(staleSummary(stale)) });
      }

      /** Each repo whose last three jobs failed with titles that share at least half their words, reported once per run. */
      async function sweepLoops(): Promise<void> {
        for (const [key, run] of [...loops]) {
          if (stopped) return;
          const newest = run.failed[run.failed.length - 1];
          if (run.failed.length < LOOP_RUN || run.reported === newest) continue;
          let titles: string[];
          try {
            const jobs = await Promise.all(run.failed.map((id) => ctx.jobs.get(id)));
            if (jobs.some((j) => !j)) continue; // a job that is gone cannot be judged
            titles = jobs.map((j) => j!.title);
          } catch {
            ctx.log.warn(`monitor: the jobs of a run of failures on repo ${run.alias} could not be read, so it is judged another day`);
            continue;
          }
          // A job on this repo may have ended while the titles were read. Then this run is not the repo's run any more: judge the
          // new one another day, and never write the old one back over it.
          if (stopped || loops.get(key) !== run || !looksLikeOneTask(titles)) continue;
          ctx.emit('monitor.loop', { repo: run.alias, jobs: [...run.failed], streak: run.streak, summary: screenDetail(loopSummary(run)) });
          const marked: LoopRun = { ...run, reported: newest! };
          loops.set(key, marked);
          await persist('a run of failed jobs', () => ctx.state.set(LOOP_KEY + key, marked));
        }
      }

      if (reflections.staleJobs || reflections.failureLoops) {
        daily = startDaily({
          ...(options.firstReflectMs !== undefined && { firstMs: options.firstReflectMs }),
          now,
          load: async () => ctx.state.get<number>(REFLECTED_KEY),
          save: (at) => persist('the time of the daily reflections', () => ctx.state.set(REFLECTED_KEY, at)),
          run: async () => {
            if (reflections.staleJobs) await sweepStale();
            if (reflections.failureLoops) await sweepLoops();
          },
          warn: (m) => ctx.log.warn(`monitor: reflections: ${m}`),
        });
      } else {
        await ctx.state.delete(REFLECTED_KEY).catch(() => undefined);
      }
    },
  });
}

export default createMonitorPlugin();
