import type { BuligEvent, EventHandler, Job, JobStatus, Plugin, PluginContext } from '@bulig/plugin-sdk';
import { matchesPattern } from '@bulig/plugin-sdk';
import type { FetchFn } from '../src/index.ts';

/** A small stand-in for the kernel: enough to drive the monitor's handlers and timers, and read what it stored and said. */
export async function fakeCtx(plugin: Plugin, opts: { config: Record<string, unknown>; state?: Map<string, unknown> }) {
  const state = opts.state ?? new Map<string, unknown>();
  const jobs = new Map<string, Job>();
  const emitted: Array<{ type: string; payload: any; jobId: string | undefined }> = [];
  const warns: string[] = [];
  const subs: Array<{ pattern: string; handler: EventHandler }> = [];
  const broken = { stateSet: false, jobsList: false, jobsGet: false };
  let seq = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  const ctx: PluginContext = {
    generation: 1,
    on: (pattern, handler) => void subs.push({ pattern, handler }),
    emit: (type, payload, jobId) => void emitted.push({ type, payload: copy(payload ?? null), jobId }),
    emitCommitted: async (type, payload, jobId) => void emitted.push({ type, payload: copy(payload ?? null), jobId }),
    can: () => true,
    require: () => {},
    jobs: {
      create: async () => {
        throw new Error('not used');
      },
      get: async (id) => {
        if (broken.jobsGet) throw new Error('store down');
        return jobs.has(id) ? copy(jobs.get(id)!) : undefined;
      },
      list: async (filter) => {
        if (broken.jobsList) throw new Error('store down');
        return [...jobs.values()].filter((j) => !filter?.status || j.status === filter.status).map(copy);
      },
      setStatus: async () => {
        throw new Error('not used');
      },
      stages: async () => [],
      startStage: async () => {
        throw new Error('not used');
      },
      finishStage: async () => {
        throw new Error('not used');
      },
    },
    state: {
      get: async (k) => (state.has(k) ? copy(state.get(k)) : undefined) as never,
      set: async (k, v) => {
        if (broken.stateSet) throw new Error('store down');
        state.set(k, copy(v));
      },
      list: async (prefix) =>
        [...state.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort()
          .map((key) => ({ key, value: copy(state.get(key)) as never })),
      delete: async (k) => state.delete(k),
    },
    log: { debug() {}, info() {}, warn: (m) => void warns.push(m), error: (m) => void warns.push(m) },
    config: opts.config,
  };
  await plugin.register(ctx);

  async function deliver(type: string, payload: unknown, jobId?: string): Promise<void> {
    const e: BuligEvent = { id: `e${++seq}`, seq, type, source: 'kernel', payload, at: new Date().toISOString(), ...(jobId && { jobId }) };
    for (const s of subs) if (matchesPattern(s.pattern, type)) await s.handler(e);
  }

  /** Add a job, or move one to a status, without an event (as a kernel this plugin missed would). */
  function setJob(id: string, status: JobStatus, opts: { repo?: string; title?: string; updatedAt?: string } = {}): void {
    const t = new Date().toISOString();
    jobs.set(id, { id, repo: opts.repo ?? '/srv/work/shop', title: opts.title ?? 'a job', body: '', status, createdAt: t, updatedAt: opts.updatedAt ?? t });
  }

  const removeJob = (id: string) => void jobs.delete(id);
  const changes = () => emitted.filter((e) => e.type === 'monitor.changed').map((e) => e.payload as { name: string; from: string; to: string; detail: string });
  const of = (type: string) => emitted.filter((e) => e.type === type).map((e) => e.payload);
  return { ctx, state, emitted, warns, deliver, setJob, removeJob, changes, of, broken };
}

/** A job id shaped like the kernel's. */
export const jobId = (n: number): string => `${n.toString(16).padStart(8, '0')}-0000-4000-8000-000000000000`;

/**
 * A fetch whose answers are queued by the test: a status and body, an error to throw, or 'hang' (waits for the abort). Every
 * call is kept, with the signal it was given.
 */
export function scriptedFetch() {
  type Answer = { status: number; body?: string | Uint8Array; chunk?: number } | { error: unknown } | 'hang' | 'hang-forever';
  const queue: Answer[] = [];
  const calls: Array<{ url: string; init: RequestInit }> = [];
  let fallback: Answer = { status: 200, body: 'ok' };
  const fn: FetchFn = (url, init) => {
    calls.push({ url, init });
    const a = queue.shift() ?? fallback;
    if (a === 'hang-forever') return new Promise<Response>(() => {});
    if (a === 'hang') {
      return new Promise<Response>((_, reject) => {
        const signal = init.signal!;
        const stop = () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        if (signal.aborted) return stop();
        signal.addEventListener('abort', stop, { once: true });
      });
    }
    if ('error' in a) return Promise.reject(a.error);
    return Promise.resolve(new Response(a.body === undefined ? null : streamOf(a.body, a.chunk), { status: a.status }));
  };
  return {
    fn,
    calls,
    push: (...a: Answer[]) => void queue.push(...a),
    always: (a: Answer) => void (fallback = a),
  };
}

/** A body as a stream of `chunk`-byte pieces. `pulled` counts the bytes the reader took. */
export function streamOf(body: string | Uint8Array, chunk = 64 * 1024, counter?: { pulled: number }): ReadableStream<Uint8Array> {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body;
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (at >= bytes.byteLength) return c.close();
      const piece = bytes.subarray(at, at + chunk);
      at += piece.byteLength;
      if (counter) counter.pulled += piece.byteLength;
      c.enqueue(piece);
    },
  });
}
