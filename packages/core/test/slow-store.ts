import type { Store, StoreTx } from '../src/index.ts';

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Milliseconds to wait, or a promise to wait for: a test that decides for itself when the call goes on (see `gate`). */
export type Delay = number | Promise<void>;

/** A call held until the test lets it go, so "the store is late" does not depend on how fast the machine is. */
export function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((r) => (enter = r));
  const released = new Promise<void>((r) => (release = r));
  return { entered, release, hold: (): Promise<void> => (enter(), released) };
}

export interface SlowOptions {
  /** How long a call waits before it reaches the real store. A function sees the method and the call number (from 1). */
  before?: number | ((method: string, n: number, args: unknown[]) => Delay);
  /** How long the answer waits after the real store has done the work, as a slow network would. */
  after?: number | ((method: string, n: number, args: unknown[]) => Delay);
  /** Return true to make this call never settle. */
  hang?: (method: string, args: unknown[], n: number) => boolean;
}

export type SlowStore = Store & {
  /** Every call that reached the real store, as "method" in the order the store did them. */
  applied: string[];
  /** Events once the real store has them (before the answer goes back), by id. */
  logged: Set<string>;
};

const METHODS = [
  'schemaVersion', 'createJob', 'getJob', 'listJobs', 'setJobStatus', 'startStage', 'getStage', 'listStages', 'finishStage',
  'getState', 'setState', 'listState', 'deleteState', 'appendEvent', 'eventsAfter', 'eventsForJob',
] as const;

const wait = async (v: number | ((m: string, n: number, a: unknown[]) => Delay) | undefined, m: string, n: number, a: unknown[]) => {
  const d = typeof v === 'function' ? v(m, n, a) : (v ?? 0);
  if (typeof d !== 'number') await d;
  else if (d > 0) await sleep(d);
};

/** Wrap any adapter so every call takes time, or never ends. Used to find the places that only worked because the store was instant. */
export function slowStore(inner: Store, options: SlowOptions = {}): SlowStore {
  let n = 0;
  const wrapped = { applied: [] as string[], logged: new Set<string>() } as unknown as Record<string, unknown> & SlowStore;
  // The same delays apply to calls made inside a transaction, which is where the kernel makes all of them.
  const delayed = (target: StoreTx) => {
    const out: Record<string, unknown> = {};
    for (const name of METHODS) {
      out[name] = async (...args: unknown[]) => {
        const call = ++n;
        await wait(options.before, name, call, args);
        if (options.hang?.(name, args, call)) return new Promise(() => {});
        wrapped.applied.push(name);
        const result = await (target[name] as (...a: unknown[]) => Promise<unknown>)(...args);
        if (name === 'appendEvent') wrapped.logged.add((result as { id: string }).id);
        await wait(options.after, name, call, args);
        return result;
      };
    }
    // The lease fence is not a store call the tests slow down: it passes straight through.
    out.assertLease = (holder: string, generation: number) => target.assertLease(holder, generation);
    return out as unknown as StoreTx;
  };
  Object.assign(wrapped, delayed(inner));
  const methods = wrapped as Record<string, unknown>;
  methods.transaction = <T>(fn: (tx: StoreTx) => Promise<T>) => inner.transaction((tx) => fn(delayed(tx)));
  methods.close = () => inner.close();
  // The lease is never slowed: it has its own path in a real adapter, and a test that wants a slow renewal says so itself.
  methods.acquireLease = (holder: string, ttlMs: number) => inner.acquireLease(holder, ttlMs);
  methods.renewLease = (holder: string, generation: number, ttlMs: number) => inner.renewLease(holder, generation, ttlMs);
  methods.releaseLease = (holder: string, generation: number) => inner.releaseLease(holder, generation);
  if (inner.abort) methods.abort = () => inner.abort!();
  return wrapped;
}
