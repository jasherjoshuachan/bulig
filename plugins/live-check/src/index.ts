import { definePlugin, type BuligEvent, type PluginContext } from '@bulig/plugin-sdk';
import { clipText } from '@bulig/text';
import { refuseUrl } from './url.ts';

export { privateV4, privateV6, refuseUrl } from './url.ts';

export interface LiveCheckConfig {
  /** Let URLs on loopback and private addresses through. For tests against a local server only. Default false. */
  allowPrivateHosts?: boolean;
}

/** Most of a body that is read. The rest is never downloaded. */
export const MAX_BODY_BYTES = 1024 * 1024;
/** Most checks one live request may carry. */
export const MAX_CHECKS = 5;
/** Reads of a version URL that fail this many times in a row end the deploy wait as an error. */
export const DEPLOY_READ_FAILS = 3;
/** How long one read of a version URL may take, in ms. */
const VERSION_TIMEOUT_MS = 10_000;
const SHA = /^[0-9a-f]{40}$/;

export type Fetched = { status: number; body: string; ms: number } | { error: string; ms: number };
export type CheckSpec = { url: string; expectStatus: number; expectText?: string; timeoutMs: number };
export type CheckResult = { url: string; status?: number; ms?: number; error?: string; missingText?: true };

const errText = (e: unknown): string => {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause;
    const why = cause instanceof Error ? `${cause.message}` : cause && typeof cause === 'object' && 'code' in cause ? String((cause as { code: unknown }).code) : '';
    return why && !e.message.includes(why) ? `${e.message} (${why})` : e.message;
  }
  return String(e);
};

/** Every running request, so a plugin stop can end it at once. Shared by the module: stop() ends the requests of every copy. */
const live = new Set<AbortController>();

/**
 * The live check (ADR 0015). Looks at the site after a merge, with no Claude, no cookies and no redirects followed:
 *
 *   deploy.requested (source url)  poll a version URL until its body holds the merge commit -> deploy.done / deploy.failed
 *   live.requested                 fetch each configured URL, N failures in a row before it counts -> live.passed / live.failed
 *
 * It never changes anything. A failure is reported; a revert needs a person's tap elsewhere.
 */
export default definePlugin({
  manifest: {
    name: 'live-check',
    version: '0.1.0',
    sdk: '1',
    description: 'Looks at the live site after a merge: waits for a version URL to serve the merge commit, then checks status and text.',
    provides: { stages: ['deploy', 'live'] },
    subscribes: ['deploy.requested', 'live.requested', 'job.status'],
    emits: ['deploy.done', 'deploy.failed', 'live.passed', 'live.failed'],
    needs: ['net.http'],
  },
  stop() {
    for (const c of live) c.abort();
    live.clear();
  },
  register(ctx: PluginContext) {
    ctx.require('net.http');
    const cfg = ctx.config as LiveCheckConfig;
    if (cfg.allowPrivateHosts !== undefined && typeof cfg.allowPrivateHosts !== 'boolean') {
      throw new Error('live-check: allowPrivateHosts must be true or false');
    }
    const allowPrivate = cfg.allowPrivateHosts === true;
    const byJob = new Map<string, Set<AbortController>>();

    ctx.on('job.status', (event: BuligEvent) => {
      const to = (event.payload as { to?: string } | null)?.to;
      if (event.jobId && (to === 'cancelled' || to === 'failed' || to === 'done')) for (const c of byJob.get(event.jobId) ?? []) c.abort();
    });

    /** Run one request with its own abort, tracked by job and by the plugin. */
    const tracked = async (jobId: string | undefined, run: (signal: AbortSignal, over: () => Promise<boolean>) => Promise<void>) => {
      const c = new AbortController();
      live.add(c);
      if (jobId) byJob.set(jobId, (byJob.get(jobId) ?? new Set()).add(c));
      const over = async () => {
        if (c.signal.aborted) return true;
        const status = jobId ? (await ctx.jobs.get(jobId))?.status : undefined;
        return c.signal.aborted || status === 'cancelled' || status === 'failed' || status === 'done';
      };
      try {
        await run(c.signal, over);
      } finally {
        live.delete(c);
        const set = jobId ? byJob.get(jobId) : undefined;
        set?.delete(c);
        if (jobId && set?.size === 0) byJob.delete(jobId);
      }
    };

    /** A pause that ends early when the signal fires. Its timer never outlives it. */
    const nap = (ms: number, signal: AbortSignal) =>
      new Promise<void>((res) => {
        if (signal.aborted || ms <= 0) return res();
        const done = () => {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          res();
        };
        const timer = setTimeout(done, ms);
        signal.addEventListener('abort', done, { once: true });
      });

    /** One GET: no redirects, no cache, no cookies, at most MAX_BODY_BYTES of body, ended by the timeout or the signal. */
    const fetchOnce = async (url: string, timeoutMs: number, signal: AbortSignal): Promise<Fetched> => {
      const started = Date.now();
      // A listener added to a signal that already fired never runs, so a fetch started now could not be stopped.
      if (signal.aborted) return { error: 'stopped', ms: 0 };
      const c = new AbortController();
      const stopIt = () => c.abort();
      signal.addEventListener('abort', stopIt, { once: true });
      const timer = setTimeout(() => c.abort(new Error(`timed out after ${timeoutMs} ms`)), timeoutMs);
      try {
        const res = await fetch(url, {
          redirect: 'manual',
          credentials: 'omit',
          cache: 'no-store',
          headers: { 'cache-control': 'no-cache', pragma: 'no-cache', 'user-agent': 'bulig-live-check' },
          signal: c.signal,
        });
        const chunks: Uint8Array[] = [];
        let size = 0;
        const reader = res.body?.getReader();
        if (reader) {
          try {
            while (size < MAX_BODY_BYTES) {
              const { done, value } = await reader.read();
              if (done) break;
              chunks.push(value);
              size += value.byteLength;
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        }
        const all = Buffer.concat(chunks.map((x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength)));
        return { status: res.status, body: all.subarray(0, MAX_BODY_BYTES).toString('utf8'), ms: Date.now() - started };
      } catch (e) {
        const reason = c.signal.reason instanceof Error && !signal.aborted ? c.signal.reason.message : errText(e);
        return { error: clipText(reason, 300), ms: Date.now() - started };
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', stopIt);
      }
    };

    // ---------- deploy wait, source url ----------
    ctx.on('deploy.requested', (event: BuligEvent) => {
      const p = (event.payload ?? {}) as Record<string, unknown>;
      // Only one plugin answers each request: a github source belongs to the github plugin.
      if (p.source !== 'url') return;
      const failed = (kind: 'failed' | 'timeout' | 'error', reason: string) => ctx.emit('deploy.failed', { kind, reason }, event.jobId);
      const url = p.url;
      const sha = typeof p.sha === 'string' ? p.sha : '';
      const deadline = typeof p.deadline === 'number' && Number.isFinite(p.deadline) ? p.deadline : NaN;
      const pollMs = typeof p.pollMs === 'number' && Number.isFinite(p.pollMs) ? Math.max(p.pollMs, 1) : NaN;
      const bad = refuseUrl(url, allowPrivate);
      if (bad) return failed('error', `deploy URL refused: ${bad}`);
      if (!SHA.test(sha)) return failed('error', `deploy request sha ${JSON.stringify(sha)} is not a full commit SHA`);
      if (Number.isNaN(deadline) || Number.isNaN(pollMs)) return failed('error', 'deploy request is missing a numeric deadline or pollMs');
      const short = sha.slice(0, 12);
      return tracked(event.jobId, async (signal, over) => {
        let fails = 0;
        let last = '';
        for (;;) {
          if (await over()) return;
          const got = await fetchOnce(url as string, VERSION_TIMEOUT_MS, signal);
          if (await over()) return;
          if ('error' in got) {
            fails++;
            last = got.error;
            if (fails >= DEPLOY_READ_FAILS) return failed('error', `could not read ${url as string} (${fails} times in a row): ${last}`);
          } else {
            fails = 0;
            // The full SHA, or its first 12 characters, anywhere in the body of a 2xx answer.
            if (got.status >= 200 && got.status < 300 && (got.body.includes(sha) || got.body.includes(short))) {
              ctx.emit('deploy.done', { sha, deployedSha: sha, via: 'exact' }, event.jobId);
              return;
            }
            last = got.status >= 200 && got.status < 300 ? `it does not serve ${short} yet` : `it answered ${got.status}`;
          }
          // A deadline already past (a restart after it ran out) still gets this one read.
          const left = deadline - Date.now();
          if (left <= 0) return failed('timeout', `${url as string} did not serve ${short} by the deadline: ${last}`);
          await nap(Math.min(pollMs, left), signal);
        }
      });
    });

    // ---------- live checks ----------
    const intIn = (v: unknown, min: number, max: number, dflt: number): number | undefined => {
      if (v === undefined) return dflt;
      return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
    };

    ctx.on('live.requested', (event: BuligEvent) => {
      const p = (event.payload ?? {}) as Record<string, unknown>;
      const failed = (kind: 'failing' | 'error', reason: string, results: CheckResult[]) => ctx.emit('live.failed', { kind, reason, results }, event.jobId);
      const settleMs = intIn(p.settleMs, 0, 3_600_000, 30_000);
      const attempts = intIn(p.attempts, 1, 10, 3);
      const retryDelayMs = intIn(p.retryDelayMs, 0, 600_000, 20_000);
      if (settleMs === undefined || attempts === undefined || retryDelayMs === undefined) {
        return failed('error', 'live request has a settleMs, attempts or retryDelayMs out of range', []);
      }
      const raw = p.checks;
      if (!Array.isArray(raw) || raw.length === 0) return failed('error', 'live request has no checks', []);
      if (raw.length > MAX_CHECKS) return failed('error', `live request has ${raw.length} checks; at most ${MAX_CHECKS}`, []);
      const checks: CheckSpec[] = [];
      for (const c of raw as Record<string, unknown>[]) {
        const bad = refuseUrl(c?.url, allowPrivate);
        if (bad) return failed('error', `check URL refused: ${bad}`, []);
        const expectStatus = intIn(c.expectStatus, 100, 599, 200);
        const timeoutMs = intIn(c.timeoutMs, 1, 120_000, 10_000);
        if (expectStatus === undefined || timeoutMs === undefined) return failed('error', `check ${c.url as string} has an expectStatus or timeoutMs out of range`, []);
        if (c.expectText !== undefined && (typeof c.expectText !== 'string' || c.expectText === '')) return failed('error', `check ${c.url as string} has an empty or non-text expectText`, []);
        checks.push({ url: c.url as string, expectStatus, timeoutMs, ...(typeof c.expectText === 'string' && { expectText: c.expectText }) });
      }

      return tracked(event.jobId, async (signal, over) => {
        await nap(settleMs, signal);
        if (await over()) return;
        // One check: up to `attempts` tries, `retryDelayMs` apart. It fails only when every try failed.
        const one = async (c: CheckSpec): Promise<{ ok: boolean; result: CheckResult }> => {
          let result: CheckResult = { url: c.url };
          for (let n = 1; n <= attempts; n++) {
            const got = await fetchOnce(c.url, c.timeoutMs, signal);
            if (signal.aborted) return { ok: false, result };
            if ('error' in got) {
              result = { url: c.url, error: got.error, ms: got.ms };
            } else if (got.status !== c.expectStatus) {
              result = { url: c.url, status: got.status, ms: got.ms, error: `answered ${got.status}, expected ${c.expectStatus}` };
            } else if (c.expectText !== undefined && !got.body.includes(c.expectText)) {
              result = { url: c.url, status: got.status, ms: got.ms, missingText: true };
            } else {
              return { ok: true, result: { url: c.url, status: got.status, ms: got.ms } };
            }
            if (n < attempts) await nap(retryDelayMs, signal);
            if (signal.aborted) return { ok: false, result };
          }
          return { ok: false, result };
        };
        const all = await Promise.all(checks.map(one));
        if (await over()) return;
        const failing = all.filter((r) => !r.ok);
        if (failing.length === 0) {
          ctx.emit('live.passed', { results: all.map((r) => r.result) }, event.jobId);
          return;
        }
        const what = failing.map((r) => `${r.result.url} (${r.result.missingText ? 'expected text missing' : r.result.error ?? 'failed'})`).join('; ');
        failed('failing', clipText(`${failing.length} of ${all.length} checks failing after ${attempts} tries each: ${what}`, 1000), all.map((r) => r.result));
      });
    });
  },
});
