import { describe, expect, it } from 'vitest';
import { MAX_BODY_BYTES, looksLikeOneTask, probe, refuseUrl, repoAlias, screenDetail, titleWords, type HttpCheck } from '../src/index.ts';
import { streamOf } from './fake.ts';

/**
 * Everything that reads response text or config text must stay linear in it (the secret-scan review of #136 found a rule that
 * took 242 s on 1 MB). Each shape below is repeated to 1 MB and served as a response body, in one piece and in 16 KB pieces, to
 * a check whose expected text is not there, so the whole capped body is decoded and searched. The needle is the worst case for
 * a naive search over a run of one letter. screenDetail is timed uncapped on 1 MB, though it only ever sees a short template,
 * and refuseUrl on a URL of each shape at its 2,000-character cap. The failure-loop detector reads task titles (person or model
 * text) of 1 MB each, and a repo path at its cap. Each step takes a few ms on a laptop; the budget is about ten
 * times the slowest, best of three so a busy CI machine does not flake it, while a quadratic step (seconds at 100 KB) still fails.
 */
const MB = 1_000_000;
const BUDGET_MS = 200;
const SHAPES = ['a.', 'ab-', 'a ', 'aaaa', 'sk-', 'eyJ.', 'password=', 'Bearer ', 'token ', 'a://b:', '\u200b', ' \t\n', 'é', '\u{1F600}', 'x', '<html>'];
const big = (shape: string) => shape.repeat(Math.ceil(MB / shape.length)).slice(0, MB);
const NEEDLE = `${'a'.repeat(199)}b`;
const check: HttpCheck = { type: 'http', name: 'site', url: 'https://example.com/', expectStatus: 200, expectText: NEEDLE, everyMin: 15, timeoutMs: 30_000 };
/** CPU time (user + system) this process has used, in ms. Other work taking the cores does not add to it, as it does to the wall clock. */
const cpuNow = (): number => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};
const bestOf3 = async (f: () => unknown) => {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = cpuNow();
    await f();
    best = Math.min(best, cpuNow() - t);
  }
  return best;
};
const timings: Record<string, number> = {};

async function under(step: string, f: (text: string) => unknown): Promise<void> {
  const slow: string[] = [];
  let worst = 0;
  for (const shape of SHAPES) {
    const text = big(shape);
    const ms = await bestOf3(() => f(text));
    worst = Math.max(worst, ms);
    if (ms >= BUDGET_MS) slow.push(`${JSON.stringify(shape)}: ${ms.toFixed(0)} ms`);
  }
  timings[step] = Math.round(worst * 10) / 10;
  expect(slow, step).toEqual([]);
}

describe(`hostile input: 1 MB of each shape finishes each step in under ${BUDGET_MS} ms`, () => {
  it('an HTTP check reading a 1 MB body in one piece and in 16 KB pieces, expected text absent', async () => {
    const signal = new AbortController().signal;
    for (const piece of [MB, 16 * 1024]) {
      await under(`probe, ${piece === MB ? 'one piece' : '16 KB pieces'}`, async (body) => {
        const got = await probe(check, async () => new Response(streamOf(body, piece), { status: 200 }), signal);
        expect(got).toEqual({ state: 'alert', detail: `answered 200, expected text not found in the first ${MAX_BODY_BYTES / 1024} KB` });
      });
    }
  });

  it('screening a 1 MB detail, and a URL of each shape at the length cap', async () => {
    await under('screenDetail, uncapped', (t) => screenDetail(t));
    await under('refuseUrl, 2000 chars', (t) => refuseUrl(`https://example.com/${encodeURIComponent(t).slice(0, 1980)}`));
  });

  it('the failure-loop detector reading 1 MB task titles, and a repo path of each shape at the 4,096-character cap', async () => {
    await under('titleWords, 1 MB title', (t) => titleWords(t));
    // Three titles of 1 MB each: one as given, one with a word added at each end, one reversed, so they are not one string.
    await under('looksLikeOneTask, three 1 MB titles', (t) => looksLikeOneTask([t, `fix ${t} footer`, [...t.slice(0, 4096)].reverse().join('') + t]));
    await under('repoAlias, 4096 chars', (t) => repoAlias(`/srv/${t.slice(0, 4091)}`));
    await under('repoAlias, 1 MB (refused by length)', (t) => repoAlias(t));
    console.info(`monitor timing, worst shape per step (ms): ${JSON.stringify(timings)}`);
  });
});
