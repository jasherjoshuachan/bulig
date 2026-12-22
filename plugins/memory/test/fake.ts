import type { BuligEvent, EventHandler, Job, Plugin, PluginContext, Stage } from '@bulig/plugin-sdk';
import { matchesPattern } from '@bulig/plugin-sdk';

/** A small stand-in for the kernel, enough to drive the memory plugin's handlers and read what it stored and said. */
export async function fakeCtx(plugin: Plugin, opts: { config?: Record<string, unknown>; grants?: string[]; state?: Map<string, unknown> } = {}) {
  const state = opts.state ?? new Map<string, unknown>();
  const jobs = new Map<string, Job>();
  const stages = new Map<string, Stage[]>();
  const emitted: Array<{ type: string; payload: any; jobId: string | undefined }> = [];
  const warns: string[] = [];
  const subs: Array<{ pattern: string; handler: EventHandler }> = [];
  const grants = new Set(opts.grants ?? ['memory.write', 'fs.export']);
  let seq = 0;
  const copy = <T>(v: T): T => JSON.parse(JSON.stringify(v));
  const ctx: PluginContext = {
    generation: 1,
    on: (pattern, handler) => void subs.push({ pattern, handler }),
    emit: (type, payload, jobId) => void emitted.push({ type, payload: copy(payload ?? null), jobId }),
    emitCommitted: async (type, payload, jobId) => void emitted.push({ type, payload: copy(payload ?? null), jobId }),
    can: (c) => grants.has(c),
    require: (c) => {
      if (!grants.has(c)) throw new Error(`denied ${c}`);
    },
    jobs: {
      create: async () => {
        throw new Error('not used');
      },
      get: async (id) => (jobs.has(id) ? copy(jobs.get(id)!) : undefined),
      list: async () => [...jobs.values()],
      setStatus: async () => {
        throw new Error('not used');
      },
      stages: async (id) => copy(stages.get(id) ?? []),
      startStage: async () => {
        throw new Error('not used');
      },
      finishStage: async () => {
        throw new Error('not used');
      },
    },
    state: {
      get: async (k) => (state.has(k) ? copy(state.get(k)) : undefined) as never,
      set: async (k, v) => void state.set(k, copy(v)),
      list: async (prefix) =>
        [...state.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
          .map((key) => ({ key, value: copy(state.get(key)) as never })),
      delete: async (k) => state.delete(k),
    },
    log: { debug() {}, info() {}, warn: (m) => void warns.push(m), error: (m) => void warns.push(m) },
    config: opts.config ?? {},
  };
  await plugin.register(ctx);

  async function deliver(type: string, payload: unknown, jobId?: string, source = 'kernel'): Promise<void> {
    const e: BuligEvent = { id: `e${++seq}`, seq, type, source, payload, at: new Date().toISOString(), ...(jobId && { jobId }) };
    for (const s of subs) if (matchesPattern(s.pattern, type)) await s.handler(e);
  }

  /** Add a job and its stages (oldest first). Stage fields not given take plain defaults. */
  function seedJob(id: string, repo: string, list: Array<Partial<Stage> & { name: string }> = []): void {
    const t = new Date().toISOString();
    jobs.set(id, { id, repo, title: 'a job', body: '', status: 'running', createdAt: t, updatedAt: t });
    stages.set(id, list.map((s, i) => ({ id: `s${i}`, jobId: id, status: 'passed', attempt: 1, startedAt: t, endedAt: t, output: null, ...s })));
  }

  const records = () => [...state.entries()].filter(([k]) => k.startsWith('mem:'));
  const of = (type: string) => emitted.filter((e) => e.type === type);
  return { ctx, state, emitted, warns, deliver, seedJob, records, of, grants };
}

export const ended = (to: 'done' | 'failed' | 'cancelled') => ({ from: 'running', to });
