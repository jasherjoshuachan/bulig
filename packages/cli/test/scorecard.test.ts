import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '@bulig/core';
import type { BuligEvent, Job, Stage } from '@bulig/plugin-sdk';
import { runCli, type Io } from '../src/index.ts';
import { asMarkdown, asText } from '../src/scorecard.ts';
import { buildScorecard, duration, median, reviewedAtHead, weekOf, type Scorecard } from '../src/scorecard-record.ts';

const NOW = new Date('2026-06-30T12:00:00.000Z');
const MIN = 60_000;
const at = (min: number) => new Date(Date.parse('2026-06-24T08:00:00.000Z') + min * MIN).toISOString();

type S = [name: string, output?: Record<string, unknown>, status?: Stage['status'], minutes?: number];
let n = 0;
/** Stages one after another, a minute each unless told otherwise. `attempt` counts the earlier ones of the same name, as the store does. */
function stagesOf(jobId: string, list: S[]): Stage[] {
  let clock = 0;
  return list.map(([name, output = {}, status = 'passed', minutes = 1], i) => {
    const startedAt = at(clock);
    clock += minutes;
    return { id: `s${++n}`, jobId, name, status, attempt: list.slice(0, i).filter((x) => x[0] === name).length + 1, startedAt, endedAt: status === 'running' ? null : at(clock), output };
  });
}
const job = (id: string, over: Partial<Job> = {}): Job => ({ id, repo: '/srv/secret-repo', title: `private title ${id}`, body: '', status: 'done', createdAt: at(0), updatedAt: at(0), ...over });

const SHIPPED: S[] = [
  ['plan', { costUsd: 0.5 }],
  ['approve-plan', {}, 'passed', 30],
  ['build', { costUsd: 1, sha: 'b1' }],
  ['docs', { costUsd: 0.25, sha: 'd1' }],
  ['review', { costUsd: 0.25, verdict: 'PASS' }],
  ['pr', { number: 7, headSha: 'd1' }],
  ['approve-merge', {}, 'passed', 10],
  ['merge', {}],
];

function card(jobs: Array<[Job, S[]]>, events: BuligEvent[] = [], days = 30): Scorecard {
  return buildScorecard({ jobs: jobs.map(([j]) => j), stages: new Map(jobs.map(([j, s]) => [j.id, stagesOf(j.id, s)])), events, now: NOW, days });
}
const row = (c: Scorecard, id: string) => {
  const r = c.rows.find((x) => x.id === id)!;
  return [r.value, r.mark];
};
const event = (type: string, source: string, payload: unknown, over: Partial<BuligEvent> = {}): BuligEvent => ({ id: `e${++n}`, seq: n, type, source, payload, jobId: 'a', at: at(5), ...over });

describe('reviewedAtHead: the merged commit is the one a reviewer passed', () => {
  const check = (list: S[]) => reviewedAtHead(stagesOf('j', list));
  const swap = (i: number, s: S) => SHIPPED.map((x, k) => (k === i ? s : x));

  it('yes for a normal job', () => expect(check(SHIPPED)).toBe(true));

  it.each<[string, S[]]>([
    ['the PR head is another commit', swap(5, ['pr', { number: 7, headSha: 'other' }])],
    ['the PR head is not on record', swap(5, ['pr', { number: 7 }])],
    ['neither commit is on record', SHIPPED.map((x) => (x[0] === 'docs' ? ['docs', {}] : x[0] === 'pr' ? ['pr', { number: 7 }] : x) as S)],
    ['the review said FAIL', swap(4, ['review', { verdict: 'FAIL' }, 'failed'])],
    ['the review gave no verdict', swap(4, ['review', {}])],
    ['there was no review', SHIPPED.filter((x) => x[0] !== 'review')],
    ['the code was edited after the review', [...SHIPPED.slice(0, 5), ['build', { sha: 'b2' }], ...SHIPPED.slice(5)]],
    ['nothing was merged', SHIPPED.slice(0, -1)],
    ['the merge failed', swap(7, ['merge', { refused: 'x' }, 'failed'])],
  ])('no when %s', (_, list) => expect(check(list)).toBe(false));

  it('a PASS from before a rebuild does not cover the rebuild', () => {
    const again: S[] = [['build', { sha: 'b2' }], ['docs', { sha: 'd2' }], ['review', { verdict: 'FAIL' }, 'failed'], ['pr', { number: 7, headSha: 'd2' }], ['merge', {}]];
    expect(check([...SHIPPED.slice(0, 6), ...again])).toBe(false);
    again[2] = ['review', { verdict: 'PASS' }];
    expect(check([...SHIPPED.slice(0, 6), ...again])).toBe(true);
  });
});

describe('the scorecard', () => {
  it('a clean job meets every bar it has data for, and a row with nothing to judge says so', () => {
    const c = card([[job('a'), SHIPPED]], [event('stage.checked', 'gate-evidence', { stage: 'plan', checked: true, unverified: [] })]);
    expect(c.jobs).toEqual({ ended: 1, done: 1, failed: 0, cancelled: 0, synthetic: 0 });
    expect(row(c, 'reviewed')).toEqual(['1 of 1', 'met']);
    expect(row(c, 'claims')).toEqual(['0 of 1', 'met']);
    expect(row(c, 'one-pr')).toEqual(['0 of 1', 'met']);
    expect(row(c, 'recovered')).toEqual(['-', 'no data']);
    expect(row(c, 'first-try')).toEqual(['4 of 4', 'info']);
    expect(row(c, 'cost')).toEqual(['$2.00', 'info']);
    // The two approvals (40 min) are the person's time, not the job's.
    expect(row(c, 'work')).toEqual(['6 min', 'info']);
    expect(row(c, 'wait')).toEqual(['40 min', 'info']);
    expect(c.weeks).toEqual([{ start: '2026-06-22', ended: 1, done: 1, costUsd: 2, workMs: 6 * MIN }]);
  });

  it('an empty record has no data anywhere, and never a pass', () => {
    const c = card([]);
    expect(c.rows.filter((r) => r.bar).map((r) => r.mark)).toEqual(['no data', 'no data', 'no data', 'no data']);
    expect(c.weeks).toEqual([]);
    expect(asText(c)).toContain('0 jobs ended');
  });

  it('a merge without a matching review, and a second PR, miss their bars', () => {
    const bad: S[] = [...SHIPPED.slice(0, 5), ['pr', { number: 8, headSha: 'x' }], ['pr', { number: 9, headSha: 'x' }], ['merge', {}]];
    const c = card([[job('a'), SHIPPED], [job('b'), bad]]);
    expect(row(c, 'reviewed')).toEqual(['1 of 2', 'missed']);
    expect(row(c, 'one-pr')).toEqual(['1 of 2', 'missed']);
  });

  it('a merge at a commit nobody approved is a merge that was not reviewed', () => {
    const other: S[] = [...SHIPPED.slice(0, -1), ['merge', { error: 'PR #8 was merged at 1234567, not the approved 89abcde' }, 'failed']];
    const closed: S[] = [...SHIPPED.slice(0, -1), ['merge', { error: 'PR #9 was closed without being merged' }, 'failed']];
    const c = card([[job('a'), SHIPPED], [job('b', { status: 'failed' }), other], [job('c', { status: 'failed' }), closed]]);
    expect(row(c, 'reviewed')).toEqual(['1 of 2', 'missed']);
  });

  it('a stage cut off in a job that is still open and was never picked up misses the bar', () => {
    const cut: S = ['build', { interrupted: true }, 'failed'];
    const c = card([[job('a'), [cut, ...SHIPPED.slice(2)]], [job('b', { status: 'running' }), [cut]], [job('t', { status: 'running', title: '[synthetic] x' }), [cut]]]);
    expect(row(c, 'recovered')).toEqual(['1 of 2', 'missed']);
    expect(c.jobs.ended).toBe(1);
  });

  it('the same PR updated by a second push is one PR', () => {
    const c = card([[job('a'), [...SHIPPED.slice(0, 6), ...SHIPPED.slice(2)]]]);
    expect(row(c, 'one-pr')).toEqual(['0 of 1', 'met']);
  });

  it('a stage cut off by a crash counts as picked up only when a later try of it ran', () => {
    const cut: S = ['build', { interrupted: true }, 'failed'];
    const c = card([[job('a'), [SHIPPED[0]!, cut, ...SHIPPED.slice(2)]], [job('b', { status: 'cancelled' }), [cut, cut]]]);
    expect(row(c, 'recovered')).toEqual(['1 of 3', 'missed']);
  });

  it('a failed first try counts although it has no cost on record; one cut off by a restart is not a try', () => {
    const c = card([[job('a'), [['plan', {}, 'failed'], ['plan', { costUsd: 1 }], ['build', { interrupted: true }, 'failed'], ['build', { costUsd: 1 }], ['test', { costUsd: 1 }]]]]);
    expect(row(c, 'first-try')).toEqual(['1 of 2', 'info']);
  });

  it('a warning counts unless a person marked it wrong, and one the gate stopped is shown apart; another plugin\'s look-alike does not count', () => {
    const warn = () => event('stage.checked', 'gate-evidence', { stage: 'plan', checked: true, unverified: ['a line'] });
    const marked = warn();
    const events = [
      warn(),
      marked,
      event('gates.warning.false', 'cli', { target: marked.id }, { jobId: undefined }),
      event('stage.failed', 'gate-promise', { stage: 'plan', blocked: true, promises: ['x'] }),
      event('stage.checked', 'pipeline-dev', { stage: 'plan', checked: true, unverified: ['x'] }),
    ];
    const c = card([[job('a'), SHIPPED]], events);
    expect(row(c, 'claims')).toEqual(['1 of 3', 'missed']);
    expect(row(c, 'stopped')).toEqual(['1 of 3', 'info']);
  });

  it('planted secrets are counted by door, and other screen notes are not', () => {
    const hit = (kinds: string[]) => event('output.screened', 'channel-cli', { screen: { blanked: true, kinds, fields: [] } });
    const c = card([[job('a'), SHIPPED]], [hit(['canary']), hit(['canary-marker', 'random-string']), hit(['random-string']), event('stage.failed', 'worker-gateway', {}), event('x', 'y', null)]);
    expect(row(c, 'canaries')).toEqual(['2', 'info']);
  });

  it('test jobs, jobs still going and jobs outside the window are left out, with their events', () => {
    const c = card(
      [
        [job('a'), SHIPPED],
        [job('t', { title: '[synthetic] smoke' }), SHIPPED],
        [job('r', { status: 'running' }), SHIPPED],
        [job('q', { status: 'cancelled', updatedAt: '2026-01-01T00:00:00.000Z' }), []],
      ],
      [
        event('stage.checked', 'gate-evidence', { stage: 'plan', checked: true, unverified: ['x'] }, { jobId: 't' }),
        event('stage.checked', 'gate-evidence', { stage: 'plan', checked: true, unverified: ['x'] }, { at: '2026-01-01T00:00:00.000Z' }),
      ],
    );
    expect(c.jobs).toEqual({ ended: 1, done: 1, failed: 0, cancelled: 0, synthetic: 1 });
    expect(row(c, 'claims')).toEqual(['-', 'no data']);
    expect(card([[job('a'), SHIPPED]], [], 1).jobs.ended).toBe(0);
  });

  it('nothing that names the work is in any form of it', () => {
    const c = card([[job('a'), [['plan', { result: 'model words', error: 'model words', costUsd: 1 }], ...SHIPPED]]], [event('stage.checked', 'gate-evidence', { stage: 'plan', checked: true, unverified: ['model words'] })]);
    for (const shown of [asText(c), asMarkdown(c), JSON.stringify(c)]) {
      for (const private_ of ['private title', 'secret-repo', 'model words', 'd1"', '#7']) expect(shown).not.toContain(private_);
    }
  });
});

describe('small parts', () => {
  it('median, week and duration', () => {
    expect([median([]), median([3, 1, 2]), median([1, 2, 3, 4])]).toEqual([0, 2, 2.5]);
    expect([weekOf('2026-06-28T23:59:59.000Z'), weekOf('2026-06-29T00:00:00.000Z'), weekOf('2026-01-01T00:00:00.000Z')]).toEqual(['2026-06-22', '2026-06-29', '2025-12-29']);
    expect([duration(4_400), duration(12 * MIN), duration(90 * MIN), duration(60 * 60 * MIN)]).toEqual(['4 s', '12 min', '1.5 h', '2.5 days']);
  });
});

describe('bulig scorecard', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

  async function world() {
    const root = mkdtempSync(join(tmpdir(), 'bulig-card-'));
    dirs.push(root);
    const cwd = join(root, 'work');
    mkdirSync(cwd);
    const dbPath = join(root, 'bulig.sqlite');
    writeFileSync(join(cwd, 'bulig.config.json'), JSON.stringify({ dbPath }));
    const store = new SqliteStore(dbPath);
    const j = await store.createJob({ repo: '/srv/secret-repo', title: 'private title' });
    for (const [name, output, status = 'passed'] of SHIPPED) await store.finishStage((await store.startStage(j.id, name)).id, status as 'passed', output);
    await store.setJobStatus(j.id, 'done');
    const before = (await store.eventsAfter(0)).length;
    await store.close();
    const out: string[] = [];
    const err: string[] = [];
    const io: Io = { out: (l) => out.push(l), err: (l) => err.push(l), cwd, home: root, env: {} };
    const run = async (...args: string[]) => {
      out.length = err.length = 0;
      return { code: await runCli(['scorecard', ...args], io), out: out.join('\n'), err: err.join('\n') };
    };
    return { run, dbPath, before };
  }

  it('reads the record the config names, in three forms, and writes nothing', async () => {
    const w = await world();
    const text = await w.run();
    expect(text).toMatchObject({ code: 0, err: '' });
    expect(text.out).toMatch(/Merged changes that passed review at the exact commit merged +1 of 1 +all +met/);
    expect((await w.run('--md')).out).toContain('| Merged changes that passed review at the exact commit merged | 1 of 1 | all | met |');
    const json = JSON.parse((await w.run('--json', '--days', '7')).out) as Scorecard;
    expect(json).toMatchObject({ days: 7, jobs: { ended: 1, done: 1 } });
    const store = new SqliteStore(w.dbPath);
    expect((await store.eventsAfter(0)).length).toBe(w.before);
    await store.close();
  });

  it('refuses a bad flag, with the usage', async () => {
    const w = await world();
    for (const args of [['--days', '0'], ['--days', '1.5'], ['--days', 'x'], ['--md', '--json'], ['--nope'], ['extra']]) expect((await w.run(...args)).code, args.join(' ')).toBe(2);
    expect((await w.run('--nope')).err).toContain('usage: bulig scorecard');
  });
});
