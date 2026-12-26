/**
 * A daily timer for a plugin's reflections (ADR 0016, point 8). The same file is in `plugins/memory`, `plugins/monitor` and
 * `plugins/self-diagnosis`: plugins do not import each other, and small copies are cheaper than an SDK change. Keep them the same.
 *
 * The run happens at most once per 24 hours of wall-clock time. The time of the last run is saved before the run starts, so a
 * restart (or a run that crashes) does not run it again within the day. The timer looks at the wall clock at least once an hour
 * rather than sleeping a whole day, because a timer's clock stops while a laptop sleeps. One timer at a time: the next is set only
 * after the current run ends, so two runs never overlap. `stop()` clears it, and nothing runs after that.
 */

export const DAY_MS = 86_400_000;
/** Longest wait between two looks at the wall clock. */
export const DAILY_CHECK_MS = 3_600_000;
/** The first look after a start: soon enough that a run that is due happens right away, after the start's own events. */
export const DAILY_FIRST_MS = 60_000;

export interface DailyOptions {
  /** Wait before the first look. Default DAILY_FIRST_MS. */
  firstMs?: number;
  now: () => number;
  /** The time of the last run, as saved by `save`, or undefined when there is none. */
  load: () => Promise<number | undefined>;
  save: (at: number) => Promise<unknown>;
  run: () => Promise<unknown>;
  warn: (message: string) => void;
}

export interface Daily {
  stop(): void;
}

const why = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function startDaily(o: DailyOptions): Daily {
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  let loaded = false;
  let last: number | undefined;

  const arm = (ms: number) => {
    if (!stopped) timer = setTimeout(() => void tick(), ms);
  };

  async function tick(): Promise<void> {
    timer = undefined;
    if (stopped) return;
    let wait = DAILY_CHECK_MS;
    try {
      if (!loaded) {
        const saved = await o.load().catch((err: unknown) => void o.warn(`could not read the time of the last daily run, so it runs now: ${why(err)}`));
        last = typeof saved === 'number' && Number.isFinite(saved) ? saved : undefined;
        loaded = true;
      }
      if (stopped) return;
      const t = o.now();
      // A saved time in the future (the clock moved back) counts as no run, so the day is not skipped.
      const since = last === undefined || last > t ? Infinity : t - last;
      if (since >= DAY_MS) {
        last = t;
        await o.save(t).catch((err: unknown) => o.warn(`could not save the time of the daily run: ${why(err)}`));
        if (!stopped) await o.run();
      } else {
        wait = Math.min(DAILY_CHECK_MS, DAY_MS - since);
      }
    } catch (err) {
      o.warn(`the daily run failed: ${why(err)}`);
    } finally {
      arm(wait);
    }
  }

  arm(o.firstMs ?? DAILY_FIRST_MS);
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = undefined;
    },
  };
}
