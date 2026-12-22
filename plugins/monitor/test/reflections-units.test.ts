import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { lastHeard, looksLikeOneTask, nextRun, parseReflections, parseRun, repoAlias, shareHalf, titleWords, LOOP_RUN, MAX_TITLE_CHARS } from '../src/index.ts';

const words = (...w: string[]) => new Set(w);
const refused = (cfg: unknown) => {
  try {
    parseReflections(cfg);
  } catch (e) {
    return (e as Error).message;
  }
  return 'accepted';
};

describe('title words', () => {
  it('lower-cases, splits on anything not a letter or digit, and drops stop words', () => {
    expect(titleWords('Fix THE Footer, fix the footer!')).toEqual(words('fix', 'footer'));
    expect(titleWords('Add a CSV export to the reports page (v2)')).toEqual(words('add', 'csv', 'export', 'reports', 'page', 'v2'));
    expect(titleWords('Arreglar el pie de página')).toEqual(words('arreglar', 'el', 'pie', 'de', 'página'));
    expect(titleWords('the and of it')).toEqual(new Set());
    expect(titleWords('')).toEqual(new Set());
  });

  it(`reads only the first ${MAX_TITLE_CHARS} characters`, () => {
    expect(titleWords(`${'x '.repeat(MAX_TITLE_CHARS / 2)}late`).has('late')).toBe(false);
  });
});

describe('sharing half the words', () => {
  it('counts exactly half, and refuses one word short of it', () => {
    const a = words('fix', 'footer', 'links', 'mobile');
    const b = words('fix', 'footer', 'header', 'nav');
    expect(shareHalf([a, b, words('fix', 'footer', 'x', 'y')])).toBe(true); // 2 common of 4 each: exactly half
    expect(shareHalf([a, b, words('fix', 'footer', 'x', 'y', 'z')])).toBe(false); // 2 of 5 is under half
    expect(shareHalf([a, b, words('fix', 'x', 'y', 'z')])).toBe(false); // the word must be in every title
  });

  it('never matches a title with no words left', () => {
    expect(shareHalf([words('fix'), words('fix'), new Set()])).toBe(false);
    expect(shareHalf([])).toBe(false);
  });

  it('judges titles after the stop words are dropped, so shared stop words do not make a loop', () => {
    // Kept, the stop words would be 3 shared of 4: a loop. Dropped, the titles share nothing.
    expect(looksLikeOneTask(['The fix of it', 'the docs of it', 'THE plan of it'])).toBe(false);
    // Dropped, these share "fix" and "footer", which is at least half of each.
    expect(looksLikeOneTask(['Fix the footer', 'fix a footer', 'Fix footer of the page'])).toBe(true);
  });

  it(`needs ${LOOP_RUN} titles`, () => {
    expect(looksLikeOneTask(['Fix the footer', 'Fix the footer'])).toBe(false);
  });
});

describe('a run of failed jobs', () => {
  it('adds each failure once, keeps the last three, counts the streak, and resets on a success', () => {
    let run = nextRun(undefined, 'j1', false, 'shop', 1);
    run = nextRun(run, 'j1', false, 'shop', 2); // the same job again counts once
    expect(run).toEqual({ alias: 'shop', failed: ['j1'], streak: 1, at: 1 });
    for (const id of ['j2', 'j3', 'j4']) run = nextRun(run, id, false, 'shop', 3);
    expect(run).toEqual({ alias: 'shop', failed: ['j2', 'j3', 'j4'], streak: 4, at: 3 });
    expect(nextRun(run, 'j5', true, 'shop', 4)).toBeUndefined();
  });

  it('reads back from state only when every field is well formed', () => {
    const good = { alias: 'shop', failed: ['00000001-0000'], streak: 1, at: 5 };
    expect(parseRun(good)).toEqual(good);
    expect(parseRun({ ...good, alias: '../etc' })).toBeUndefined();
    expect(parseRun({ ...good, failed: ['a', 'b', 'c', 'd'] })).toBeUndefined();
    expect(parseRun({ ...good, failed: ['has space'] })).toBeUndefined();
    expect(parseRun({ ...good, streak: 0 })).toBeUndefined();
    expect(parseRun({ ...good, title: 'x' })).toEqual(good); // an extra field is not carried
    expect(parseRun('x')).toBeUndefined();
  });
});

describe('repo alias', () => {
  it('is the last part of the path, cut to safe characters, and never a credential or a cut path', () => {
    expect(repoAlias('/srv/work/shop')).toBe('shop');
    expect(repoAlias('/srv/work/shop/')).toBe('shop');
    expect(repoAlias('C:\\work\\my shop')).toBe('my-shop');
    expect(repoAlias(`/srv/ghp_${'A1b2C3d4E5'.repeat(4)}/shop`)).toBe('withheld');
    expect(repoAlias(`/srv/${'a'.repeat(5000)}`)).toBe('unnamed');
    expect(repoAlias('/')).toBe('unnamed');
  });
});

describe('last heard', () => {
  it('is the later of the last event and the store time, else when the job was first seen', () => {
    const t0 = Date.parse('2026-12-01T00:00:00Z');
    expect(lastHeard({ at: 9, heard: t0 + 5 }, new Date(t0).toISOString(), 0)).toBe(t0 + 5);
    expect(lastHeard({ at: 9, heard: t0 - 5 }, new Date(t0).toISOString(), 0)).toBe(t0);
    expect(lastHeard({ at: 9 }, 'not a date', 0)).toBe(9);
    expect(lastHeard(undefined, 'not a date', 7)).toBe(7);
  });
});

describe('reflections config', () => {
  it('is on by default, turns each part off, and refuses anything else naming the plugin', () => {
    expect(parseReflections({ checks: [] })).toEqual({ staleJobs: true, failureLoops: true });
    expect(parseReflections({ reflections: { staleJobs: false } })).toEqual({ staleJobs: false, failureLoops: true });
    expect(refused({ reflections: { failureLoops: 'no' } })).toBe('monitor: reflections: failureLoops must be true or false');
    expect(refused({ reflections: { staleJob: false } })).toBe('monitor: reflections: unknown field "staleJob"');
    expect(refused({ reflections: [] })).toBe('monitor: reflections must be an object');
  });
});

it('the daily timer is the same file in the memory and monitor plugins', () => {
  const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
  expect(read('../src/daily.ts')).toBe(read('../../memory/src/daily.ts'));
});
