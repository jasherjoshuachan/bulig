import { definePlugin, type BuligEvent, type Job, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { findSecrets } from '@bulig/secret-scan';
import { fingerprint, parseConfig, type Check, type ErrorCheck, type IdleCheck } from './config.ts';
import { probe, type FetchFn, type Finding, type MonitorState } from './http.ts';

export { parseConfig, refuseUrl, fingerprint, MAX_CHECKS, HTTP_EVERY_MIN, WATCH_EVERY_MIN, HTTP_TIMEOUT_MS } from './config.ts';
export type { Check, HttpCheck, IdleCheck, ErrorCheck } from './config.ts';
export { probe, MAX_BODY_BYTES, type FetchFn, type Finding, type MonitorState } from './http.ts';

/** Most jobs whose last-seen time is kept. A new job past this drops the one seen longest ago. */
export const MAX_SEEN = 1000;
/** Most `stage.failed` times kept for the error checks. */
export const MAX_FAILS = 1000;
/** Most job ids an idle detail names; the rest are counted. */
const MAX_NAMED = 5;
const MIN_MS = 60_000;
/**
 * Statuses of a job that is still going. A seen time for a job in none of these is dropped. The idle check needs only `running`;
 * the other two keep the seen times that step 6's stale-job sweep reads (`awaiting_approval` with no event for 24 hours).
 */
const LIVE_STATUSES = ['queued', 'running', 'awaiting_approval'] as const;
const TERMINAL = new Set(['done', 'failed', 'cancelled']);
const JOB_ID = /^[A-Za-z0-9-]{1,64}$/;

const CHECK_KEY = 'check:';
const SEEN_KEY = 'seen:';
const FAILS_KEY = 'fails';

/** What the plugin keeps per check: the state last reported, and which version of the check found it. */
interface Stored {
  state: MonitorState;
  fp: string;
}
/** A job's last-seen time, and the status it last moved to when known. Step 6's stale-job sweep reads the same times. */
interface Seen {
  at: number;
  status?: string;
}

const isStored = (v: unknown): v is Stored =>
  !!v && typeof v === 'object' && ['ok', 'alert', 'unknown'].includes((v as Stored).state) && typeof (v as Stored).fp === 'string';
const isSeen = (v: unknown): v is Seen => !!v && typeof v === 'object' && Number.isFinite((v as Seen).at);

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
 */
export function createMonitorPlugin(options: { now?: () => number; fetch?: FetchFn } = {}): Plugin {
  const now = options.now ?? (() => Date.now());
  // Looked up at call time, not kept from load, so a test harness that swaps fetch sees the call.
  const fetchFn: FetchFn = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const timers = new Map<string, NodeJS.Timeout>();
  const inflight = new Set<AbortController>();
  let stopped = false;

  return definePlugin({
    manifest: {
      name: 'monitor',
      version: '0.1.0',
      sdk: '1',
      description: 'Runs HTTP, idle-job and failed-stage checks on its own timer and reports only when a check changes state.',
      subscribes: ['job.status', 'stage.*'],
      emits: ['monitor.changed'],
      needs: ['net.http'],
    },
    stop() {
      stopped = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const c of inflight) c.abort();
      inflight.clear();
    },
    async register(ctx: PluginContext) {
      const checks = parseConfig(ctx.config);
      if (checks.some((c) => c.type === 'http')) ctx.require('net.http');
      stopped = false;
      const fps = new Map(checks.map((c) => [c.name, fingerprint(c)]));
      const tracksJobs = checks.some((c) => c.type === 'idle');
      const tracksFails = checks.some((c) => c.type === 'error');
      const failWindowMs = Math.max(0, ...checks.map((c) => (c.type === 'error' ? c.windowMin * MIN_MS : 0)));
      const last = new Map<string, Stored>();
      const seen = new Map<string, Seen>();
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
          if (tracksJobs && isSeen(value) && seen.size < MAX_SEEN) seen.set(key.slice(SEEN_KEY.length), { ...value, at: restartedAt });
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
      const touch = (jobId: string, status?: string): Promise<unknown> => {
        const prev = seen.get(jobId);
        if (!prev && seen.size >= MAX_SEEN) {
          let oldest: string | undefined;
          for (const [id, s] of seen) if (oldest === undefined || s.at < seen.get(oldest)!.at) oldest = id;
          if (oldest !== undefined) forget(oldest);
        }
        const kept = status ?? prev?.status;
        const next: Seen = kept === undefined ? { at: now() } : { at: now(), status: kept };
        seen.set(jobId, next);
        return persist('a seen time', () => ctx.state.set(SEEN_KEY + jobId, next));
      };

      ctx.on('job.status', (e: BuligEvent) => {
        if (!tracksJobs || !e.jobId || !JOB_ID.test(e.jobId)) return;
        const to = (e.payload as { to?: unknown } | null)?.to;
        if (typeof to === 'string' && TERMINAL.has(to)) return forget(e.jobId);
        return touch(e.jobId, typeof to === 'string' ? to : undefined).then(() => undefined);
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
      async function idle(check: IdleCheck): Promise<Finding | undefined> {
        let live: Job[];
        try {
          live = (await Promise.all(LIVE_STATUSES.map((status) => ctx.jobs.list({ status })))).flat();
        } catch {
          return { state: 'unknown', detail: 'could not run: the job list could not be read' };
        }
        if (stopped) return undefined;
        const liveIds = new Set(live.map((j) => j.id));
        for (const id of [...seen.keys()]) if (!liveIds.has(id)) forget(id); // jobs that ended, or are gone
        const t = now();
        const quiet: string[] = [];
        for (const job of live) {
          if (job.status !== 'running' || !JOB_ID.test(job.id)) continue;
          // A running job never seen (it started before this plugin did) is counted from now, not from an old record.
          if (!seen.has(job.id)) await touch(job.id, 'running');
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
    },
  });
}

export default createMonitorPlugin();
