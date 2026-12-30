/**
 * Waits between the tries of a store call that must not be lost, in ms: about ten seconds in all. That is one heartbeat of the
 * executor lease (ADR 0010), and a failed renewal is not retried: a store that is away for longer ends the kernel, and the next start
 * picks up what is left. So the tries and the restart together leave no gap.
 */
const WAITS = [50, 250, 1000, 2000, 3000, 4000];
const LIMIT_MS = WAITS.reduce((a, b) => a + b, 0);

/** Errors a second try cannot change, by name: the kernel's own classes are not in the SDK. A ReplayedError says the event is already there; a TypeError is a value that cannot be stored. */
const FINAL = new Set(['ReplayedError', 'StoreBrokenError', 'StoreClosedError', 'StageClaimedError', 'StageNotClaimedError', 'CapabilityDeniedError', 'TypeError']);

/**
 * Make a store call, and make it again for a while if it fails. A call that failed or timed out was rolled back (ADR 0007), so trying
 * again never does the work twice. `onRetry` hears each failure that is followed by another try. The last error is thrown.
 */
export async function untilStored<T>(call: () => Promise<T>, onRetry: (err: unknown) => void = () => {}): Promise<T> {
  let giveUpAt = Infinity;
  for (let n = 0; ; n++) {
    try {
      return await call();
    } catch (err) {
      giveUpAt = Math.min(giveUpAt, Date.now() + LIMIT_MS);
      const wait = WAITS[n];
      // The clock as well as the count: calls that each time out are slow, and the caller is holding up whoever waits behind it.
      if (wait === undefined || Date.now() + wait > giveUpAt || (err instanceof Error && FINAL.has(err.name))) throw err;
      onRetry(err);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
