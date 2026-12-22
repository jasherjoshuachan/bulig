import type { HttpCheck } from './config.ts';

/** Most of a response body that is read. The rest is never downloaded. */
export const MAX_BODY_BYTES = 256 * 1024;

export type MonitorState = 'ok' | 'alert' | 'unknown';

/** What one run of a check found. `detail` is a fixed template filled with numbers and names, never text from a response. */
export interface Finding {
  state: MonitorState;
  detail: string;
}

export type FetchFn = (url: string, init: RequestInit) => Promise<Response>;

const CODE = /^[A-Z][A-Z0-9_]{1,31}$/;

/** A system error code (ECONNREFUSED, ENOTFOUND) from a failed fetch, when it has one of the plain form. Nothing else of the error is kept. */
function codeOf(e: unknown): string | undefined {
  for (let x: unknown = e, i = 0; x && typeof x === 'object' && i < 4; x = (x as { cause?: unknown }).cause, i++) {
    const code = (x as { code?: unknown }).code;
    if (typeof code === 'string' && CODE.test(code)) return code;
  }
  return undefined;
}

/** Read at most MAX_BODY_BYTES of a body and decode it as UTF-8. Stops reading at the cap and cancels the rest. */
async function cappedText(res: Response): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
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
  const all = Buffer.concat(chunks.map((x) => Buffer.from(x.buffer, x.byteOffset, x.byteLength)));
  return new TextDecoder('utf-8').decode(all.subarray(0, MAX_BODY_BYTES));
}

/**
 * One GET for an HTTP check: no redirects followed, no cookies, no cache, at most MAX_BODY_BYTES read, ended by the check's
 * timeout or by `signal` (the plugin stopping). Returns undefined when `signal` ended it, so a stopped plugin says nothing.
 *
 * An answer with the wrong status, or without the expected text, is `alert`. No answer at all (a timeout, a refused
 * connection, a name that does not resolve) is `unknown`: the monitor cannot tell a site that is down from its own network
 * being down, so it does not claim either (ADR 0016, point 7: fail open).
 */
export async function probe(check: HttpCheck, fetchFn: FetchFn, signal: AbortSignal): Promise<Finding | undefined> {
  if (signal.aborted) return undefined;
  const c = new AbortController();
  const stopIt = () => c.abort();
  signal.addEventListener('abort', stopIt, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    c.abort();
  }, check.timeoutMs);
  try {
    const res = await fetchFn(check.url, {
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache', 'user-agent': 'bulig-monitor' },
      signal: c.signal,
    });
    if (res.status !== check.expectStatus) {
      await res.body?.cancel().catch(() => {});
      return { state: 'alert', detail: `answered ${res.status}, expected ${check.expectStatus}` };
    }
    if (check.expectText === undefined) {
      await res.body?.cancel().catch(() => {});
      return { state: 'ok', detail: `answered ${res.status}` };
    }
    const body = await cappedText(res);
    if (signal.aborted) return undefined;
    return body.includes(check.expectText)
      ? { state: 'ok', detail: `answered ${res.status} with the expected text` }
      : { state: 'alert', detail: `answered ${res.status}, expected text not found in the first ${MAX_BODY_BYTES / 1024} KB` };
  } catch (e) {
    if (signal.aborted) return undefined;
    if (timedOut) return { state: 'unknown', detail: `no answer: timed out after ${Math.round(check.timeoutMs / 1000)} s` };
    const code = codeOf(e);
    return { state: 'unknown', detail: code ? `no answer (${code})` : 'no answer' };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stopIt);
  }
}
