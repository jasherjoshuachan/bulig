import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { CapabilityDeniedError, matchesPattern, type BuligEvent, type EventHandler } from '@bulig/plugin-sdk';
import type { QueueTx, StoreQueue } from './queue.ts';
import { DuplicateEventError } from './store.ts';

interface Subscription {
  plugin: string;
  /** The plugin's name and the order of this subscription: two handlers of one plugin on one event must not share ids. */
  key: string;
  pattern: string;
  handler: EventHandler;
}

/** One run of one handler on one event: what an event it emits is derived from (ADR 0010, addendum of 18 Oct 2026). */
export interface Cause {
  eventId: string;
  handler: string;
  /** Events this run has written so far. The next one takes this number, so two emits of one type in one run get different ids. */
  next: number;
  /** Stages this run has opened so far. Counted apart from `next`, so opening a stage never moves the id of an event. */
  nextOpen: number;
}

/**
 * A handler run again for an event wrote different content into a place the first run already filled (same event, handler,
 * position and type). The first content stays, because that is what was delivered. The new content was not written, and this says so.
 */
export class ReplayDivergedError extends Error {
  constructor(
    public readonly existing: BuligEvent,
    public readonly wanted: { payload: unknown; jobId: string | undefined },
  ) {
    super(
      `A replayed handler run wrote "${existing.type}" with different content than the first run did, so the first was kept and this was not written ` +
        `(event ${existing.id}). The handler branched on the record, and the record changed between the runs.`,
    );
    this.name = 'ReplayDivergedError';
  }
}

/** JSON with object keys sorted, after the round trip a store would give it, so the same content compares equal on both engines. */
function canonical(value: unknown): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(sort) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([k, x]) => [k, sort(x)])) : v;
  return JSON.stringify(sort(JSON.parse(JSON.stringify(value ?? null))));
}

/** True when a replayed emit asked for different content than the stored event holds. A value that cannot be compared is not called different. */
function differs(input: EmitInput, existing: BuligEvent): boolean {
  try {
    return canonical(input.payload) !== canonical(existing.payload) || (input.jobId ?? undefined) !== (existing.jobId ?? undefined);
  } catch {
    return false;
  }
}

/**
 * An event with a derived or given id was already in the log, so the whole task that met it is a replay: it was rolled back,
 * nothing was delivered, and `existing` is what the log holds under that id.
 */
export class ReplayedError extends Error {
  /** What the call that wrote the event should answer, set by the kernel for a job call: the job as the record holds it. */
  result?: unknown;

  constructor(public readonly existing: BuligEvent) {
    super(`Event ${existing.id} (${existing.type}) was already written, so this task was a replay and wrote nothing`);
    this.name = 'ReplayedError';
  }
}

/**
 * The id of an event that a handler's run caused: a hash of the event it was handling, the handler, the number of events the
 * run had written before this one, and the type. Same inputs, same id, so a handler run twice for one event asks for the same ids.
 * Shaped as a UUID (version 8, the custom one) so it fits wherever a random id does.
 */
export function derivedEventId(causeId: string, handler: string, ordinal: number, type: string): string {
  const h = createHash('sha256').update(['bulig.event.v1', causeId, handler, String(ordinal), type].join('\0')).digest();
  h[6] = (h[6]! & 0x0f) | 0x80;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

export interface EmitInput {
  type: string;
  source: string;
  payload?: unknown;
  jobId?: string | undefined;
  /** An id the source already knows (kernel-internal; plugins cannot pass one). Without it the id is derived from the cause, or random. */
  id?: string | undefined;
}

export interface EmitOptions {
  /** Tell `onError` when the event is not written. Default true; false when the caller waits for the answer and hears it. */
  report?: boolean;
  /** Holds the event's id between the tries of one emit. Pass the same object to each. */
  place?: { id?: string };
}

/**
 * ADR 0002 with an async store: write to the log first, then deliver, in log order.
 *
 * Every event is written by a task on the kernel's store queue, inside the task's transaction. Subscribers hear it
 * only after that transaction has committed, and before the next task starts. The queue runs one task at a time in the
 * order they were queued, so delivery order is commit order is log order, and a handler never sees an event that is
 * not in the log. An event whose task rolled back (a timeout, a failed write) is never delivered. An event emitted from inside a handler is queued behind the task that is
 * delivering the current one, so it is written and delivered after it.
 *
 * Handlers are started, not awaited. The worker's handler runs a Claude process for up to 20 minutes, and the next
 * event must not wait for it.
 */
export class Bus {
  private subs: Subscription[] = [];
  /** Async handlers that have not finished yet, with the seq of the event each one is working on, and what track() was given. */
  private inflight = new Map<Promise<void>, number>();
  private lastDelivered = 0;
  /** The handler run the current code is inside, so an emit knows which event caused it. */
  private causes = new AsyncLocalStorage<Cause | undefined>();
  /** How many handlers each plugin has subscribed so far, so a handler's key counts within its own plugin. */
  private perPlugin = new Map<string, number>();

  constructor(
    private queue: StoreQueue,
    /** Event type -> the capability a plugin needs to emit it. */
    private eventCapabilities: Readonly<Record<string, string>> = {},
    /** Told when an event was not written (the store timed out or failed, and the task rolled back). Nothing was delivered for it. */
    private onError: (err: unknown, input: EmitInput) => void = () => {},
  ) {}

  subscribe(plugin: string, pattern: string, handler: EventHandler): void {
    // Numbered within the plugin, not across the bus: enabling another plugin, or a change in how many handlers another plugin
    // has, must not move this plugin's keys, because the keys are part of event ids that outlive a restart.
    const n = this.perPlugin.get(plugin) ?? 0;
    this.perPlugin.set(plugin, n + 1);
    this.subs.push({ plugin, key: `${plugin}#${n}`, pattern, handler });
  }

  /** The handler run this call is inside, if any. Taken when a write is asked for, so it is the caller's and not the queue's. */
  currentCause(): Cause | undefined {
    return this.causes.getStore();
  }

  /**
   * Queue an event. The promise settles with the event once it is committed to the log and delivered, or rejects if it
   * was not written. Nobody has to wait on it: a failed write is also reported to `onError`.
   */
  emit(input: EmitInput, options: EmitOptions = {}): Promise<BuligEvent> {
    const cause = this.currentCause();
    const { place } = options;
    // Taken once, at the first try, so a later try asks for the same id whatever this run has emitted since.
    if (place && input.id === undefined && cause) place.id ??= derivedEventId(cause.eventId, cause.handler, cause.next++, input.type);
    const placed = place?.id === undefined ? input : { ...input, id: place.id };
    const written = this.queue.run(`emit ${input.type}`, (tx) => this.record(tx, placed, cause)).catch((err: unknown) => {
      // A replay is not a failure: the event is already in the log and was delivered then.
      if (err instanceof ReplayedError) {
        // But if the replayed run now asks for other content in that place, the old content is kept and the difference is said out loud,
        // where it used to be dropped without a word. Only for an id derived from a cause: a source that names its own id has its own rule.
        if (cause && input.id === undefined && differs(input, err.existing)) {
          this.onError(new ReplayDivergedError(err.existing, { payload: input.payload, jobId: input.jobId }), input);
        }
        return err.existing;
      }
      throw err;
    });
    // A caller that waits for the answer (emitCommitted) hears the failure itself; no need to log it as well.
    if (options.report !== false) written.catch((err: unknown) => this.onError(err, input));
    else written.catch(() => {});
    return written;
  }

  /** Say that an event was not written after all, when the last try was made by the caller. */
  lost(err: unknown, input: EmitInput): void {
    this.onError(err, input);
  }

  /** A plugin's store call, for idle(): between two tries nothing is on the queue, but the work is not over. */
  track(work: Promise<unknown>): void {
    const over: Promise<void> = work.then(
      () => {},
      () => {},
    );
    // Not the work of a delivered event, so settle() does not wait for it.
    this.inflight.set(over, Infinity);
    void over.then(() => this.inflight.delete(over));
  }

  /**
   * Emit on behalf of a plugin. If the event type needs a capability, the plugin must hold it
   * (declared in needs and granted in config), or nothing is written and nothing is dispatched.
   * That check throws here, in the caller's own call, before anything is queued.
   */
  emitFrom(plugin: string, caps: ReadonlySet<string>, input: Omit<EmitInput, 'source'>, options: EmitOptions = {}): Promise<BuligEvent> {
    const needed = Object.hasOwn(this.eventCapabilities, input.type) ? this.eventCapabilities[input.type] : undefined;
    if (needed && !caps.has(needed)) {
      throw new CapabilityDeniedError(`Plugin "${plugin}" was denied "${needed}" (needed to emit "${input.type}")`);
    }
    return this.emit({ ...input, source: plugin }, options);
  }

  /**
   * Write an event from inside a task that is already running on the queue, and deliver it once that task commits. The
   * kernel uses this when a state change and its event must be one step: they commit together or not at all.
   */
  async record(tx: QueueTx, input: EmitInput, cause?: Cause): Promise<BuligEvent> {
    // An event a handler causes gets an id derived from its cause. One with no cause (kernel.started, input from outside)
    // gets a random one, unless its source gave a stable id.
    const place = input.id === undefined && cause ? cause.next++ : undefined;
    const id = place === undefined ? input.id : derivedEventId(cause!.eventId, cause!.handler, place, input.type);
    let event: BuligEvent;
    try {
      event = await tx.appendEvent({
        ...(id !== undefined && { id }),
        type: input.type,
        source: input.source,
        payload: input.payload ?? null,
        ...(input.jobId !== undefined && { jobId: input.jobId }),
      });
    } catch (err) {
      // Already written, so this task is a replay. Throwing rolls the whole task back (a change that went with the event is
      // undone with it) and drops the delivery, so nothing is done or announced twice.
      if (err instanceof DuplicateEventError && err.existing) throw new ReplayedError(err.existing);
      // Nothing was written, so the place is free again: a second try takes the same one, as a run where nothing failed would.
      if (place !== undefined && cause!.next === place + 1) cause!.next = place;
      throw err;
    }
    tx.afterCommit(() => this.dispatch(event));
    return event;
  }

  /**
   * Resolve when nothing is left to write or deliver and no handler is still running, or after `timeoutMs`. The kernel
   * waits on this before it closes the store, so a handler that is mid-way through a git command can still write its answer.
   */
  async idle(timeoutMs = 10_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.queue.pending === 0 && this.inflight.size === 0) return;
      const left = deadline - Date.now();
      if (left <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.queue.idle().then(() => Promise.allSettled([...this.inflight.keys()])),
        new Promise<void>((r) => (timer = setTimeout(r, left))),
      ]);
      clearTimeout(timer);
    }
  }

  /**
   * Resolve when every event written so far has been delivered and the handlers started for them have returned.
   * Handlers started later, for events those handlers emit, are not waited for: a Claude run that a handler starts
   * does not hold this up. This is how a caller knows that whoever listens has acted on what it just emitted.
   */
  async settle(): Promise<void> {
    await this.queue.idle();
    const upTo = this.lastDelivered;
    for (;;) {
      const mine = [...this.inflight].filter(([, seq]) => seq <= upTo).map(([p]) => p);
      if (mine.length === 0) return;
      await Promise.allSettled(mine);
    }
  }

  /** All events after `afterSeq` (default: everything), oldest first. */
  replay(afterSeq = 0): Promise<BuligEvent[]> {
    return this.queue.run('replay', (tx) => tx.eventsAfter(afterSeq));
  }

  history(jobId: string): Promise<BuligEvent[]> {
    return this.queue.run('history', (tx) => tx.eventsForJob(jobId));
  }

  private dispatch(event: BuligEvent): void {
    // Dispatch runs in the async context of whoever caused the commit, which may be another handler's run. Leave that context
    // first: the handlers each get a cause of their own below, and the failure path (and the hookup of its .catch) must have none,
    // or a plugin.error would be recorded as an event the emitting handler caused and take one of its ordinals.
    // This is run(undefined), not exit(): on Node 22, exit() lets the outer store come back after the first nested run(), so the
    // .catch hookup below would still carry the emitter's cause (reproduced on 22.23.3).
    this.causes.run(undefined, () => {
      const seq = event.seq ?? this.lastDelivered;
      this.lastDelivered = seq;
      for (const sub of this.subs) {
        if (!matchesPattern(sub.pattern, event.type)) continue;
        try {
          const cause: Cause = { eventId: event.id, handler: sub.key, next: 0, nextOpen: 0 };
          const result = this.causes.run(cause, () => sub.handler(event));
          if (result) {
            const tracked: Promise<void> = result.catch((err: unknown) => this.fail(sub, event, err));
            const forget = () => void this.inflight.delete(tracked);
            this.inflight.set(tracked, seq);
            tracked.then(forget, forget);
          }
        } catch (err) {
          this.fail(sub, event, err);
        }
      }
    });
  }

  private fail(sub: Subscription, event: BuligEvent, err: unknown): void {
    // A broken plugin.error handler must not loop forever.
    if (event.type === 'plugin.error') return;
    // The id comes from the event and the subscriber, not from a random draw: if the same subscriber fails again on the same
    // event (a redelivery), the second plugin.error is a duplicate of the first and is dropped, where a random id would log it twice.
    // The cost is that a later failure with a different message is not recorded; the first one is.
    void this.emit({
      id: derivedEventId(event.id, `failed:${sub.key}`, 0, 'plugin.error'),
      type: 'plugin.error',
      source: 'kernel',
      jobId: event.jobId,
      payload: {
        plugin: sub.plugin,
        eventId: event.id,
        eventType: event.type,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}
