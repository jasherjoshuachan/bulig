import { CapabilityDeniedError } from '@bulig/plugin-sdk';
import { ReplayedError } from './bus.ts';
import { StoreBrokenError, StoreClosedError } from './queue.ts';
import { DuplicateEventError, LeaseHeldError, LeaseLostError, StageClaimedError, StageNotClaimedError, StoreFatalError, StoreInputError } from './store.ts';

/**
 * How long a plugin's store call is tried again after its first failure (ADR 0027). It must outlast a heartbeat of the lease (10 s) with
 * room to spare: a store that is away over a heartbeat ends the kernel, because a failed renewal is not retried (ADR 0010), and the next
 * start picks up what is left. A window shorter than that leaves outages that neither the tries nor a restart covers.
 */
export const STORE_RETRY_MS = 15_000;
const FIRST_WAITS = [50, 200, 750];
const WAIT = 1500;

const FINAL = [
  StoreBrokenError, StoreClosedError, StoreFatalError, StoreInputError, LeaseHeldError, LeaseLostError,
  StageClaimedError, StageNotClaimedError, DuplicateEventError, ReplayedError, CapabilityDeniedError, TypeError,
];
/** What a database says of the statement or its values, not of itself: SQLite constraints, Postgres classes 22, 23 and 42. */
const REFUSED = /^(SQLITE_(CONSTRAINT|MISMATCH|TOOBIG|RANGE)|(22|23|42)[0-9A-Z]{3}$)/;

/** Errors another try cannot change. Anything not known to be one is tried again. */
const isFinal = (err: unknown) => FINAL.some((c) => err instanceof c) || REFUSED.test(String((err as { code?: unknown } | undefined)?.code ?? ''));

/**
 * Make a store call, and make it again until it holds or `windowMs` after its first failure is over. A task that failed or timed out was
 * rolled back (ADR 0007), so trying again never does the work twice. Throws the last error. `stale` says that a newer write has been asked
 * for in the meantime: this one is then not made again, because it would land on top of the newer one.
 */
export async function untilStored<T>(windowMs: number, call: () => Promise<T>, onRetry: (err: unknown) => void, stale: () => boolean = () => false): Promise<T> {
  let giveUpAt: number | undefined;
  for (let n = 0; ; n++) {
    try {
      return await call();
    } catch (err) {
      giveUpAt ??= Date.now() + windowMs;
      const left = giveUpAt - Date.now();
      if (isFinal(err) || left <= 0 || stale()) throw err;
      if (n === 0) onRetry(err);
      // The last try comes as the window closes, so the whole window is used.
      await new Promise((r) => setTimeout(r, Math.min(FIRST_WAITS[n] ?? WAIT, left)));
      if (stale()) throw err;
    }
  }
}
