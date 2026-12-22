import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel, type Kernel } from '@bulig/core';
import { definePlugin, type BuligEvent } from '@bulig/plugin-sdk';
import gate, { type EvidenceRecord } from '../src/index.ts';

const dirs: string[] = [];
const kernels: Kernel[] = [];
afterEach(async () => {
  for (const k of kernels.splice(0)) await k.stop().catch(() => {});
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const run = (target: string, ok = true): EvidenceRecord => ({ tool: 'Bash', kind: 'run', target, ok });
const read = (target: string): EvidenceRecord => ({ tool: 'Read', kind: 'read', target, ok: true });
const edit = (target: string): EvidenceRecord => ({ tool: 'Edit', kind: 'edit', target, ok: true });

/**
 * The real gate between a stand-in worker and a plain listener. The stand-in is named like the real worker, so the
 * gate's default trust applies. `say` makes it finish a stage the way the worker would: the text and the records.
 */
async function rig(config: Record<string, unknown> = {}, workerName = 'worker-claude-code') {
  const dir = mkdtempSync(join(tmpdir(), 'bulig-gate-'));
  dirs.push(dir);
  const seen: BuligEvent[] = [];
  let say: (stage: string, result: string, evidence?: unknown, jobId?: string, extra?: Record<string, unknown>) => void = () => {};
  const worker = definePlugin({
    manifest: { name: workerName, version: '0.1.0', sdk: '1', description: 'stand-in', emits: ['stage.completed'] },
    register(ctx) {
      say = (stage, result, evidence, jobId = 'job-1', extra = {}) =>
        ctx.emit('stage.completed', { stage, ok: true, result, sessionId: 's', costUsd: 0.01, ...(evidence !== undefined && { evidence }), ...extra }, jobId);
    },
  });
  const listener = definePlugin({
    manifest: { name: 'listener', version: '0.1.0', sdk: '1', description: 'records', subscribes: ['stage.*'] },
    register(ctx) {
      ctx.on('stage.*', (e) => void seen.push(e));
    },
  });
  const warnings: string[] = [];
  const k = createKernel({
    dbPath: join(dir, 'db.sqlite'),
    plugins: [worker, gate, listener],
    enabled: [workerName, 'gate-evidence', 'listener'],
    pluginConfig: { 'gate-evidence': config },
    logger: { debug() {}, info() {}, warn: (m) => void warnings.push(m), error() {} },
  });
  kernels.push(k);
  await k.start();
  const after = (type: string) => seen.filter((e) => e.type === type).map((e) => e.payload as Record<string, any>);
  // Delivery is asynchronous now (the event is written first), so wait until every handler has seen it.
  return { k, say: async (...a: Parameters<typeof say>) => { say(...a); await k.bus.idle(); }, seen, after, warnings };
}

describe('a claim with evidence', () => {
  it('passes with nothing marked', async () => {
    const r = await rig();
    await r.say('test', 'Ran the suite. All tests pass.\nVERDICT: PASS', [read('src/a.ts'), run('pnpm test')]);
    await r.say('build', 'I fixed the parser in `src/a.ts`, and the typecheck passes.', [read('src/a.ts'), edit('/wt/src/a.ts'), run('pnpm typecheck')]);
    const checked = r.after('stage.checked');
    expect(checked).toHaveLength(2);
    expect(checked.map((c) => c.unverified)).toEqual([[], []]);
    expect(checked[0]).toMatchObject({ stage: 'test', ok: true, checked: true, mode: 'warn', evidenceSummary: 'Evidence this turn: 1 read, 1 commands run' });
    expect(checked[0]!.evidenceLines).toEqual(['read src/a.ts', 'ran pnpm test (ok)']);
    expect(r.after('stage.failed')).toEqual([]);
  });

  it('stores the full log beside the short list, past the 12-line cut', async () => {
    const recs = [...Array.from({ length: 20 }, (_, n) => run(`npx playwright test t${n}`, false)), run('npx playwright test tests/x.spec.ts')];
    const r = await rig();
    await r.say('test', 'Ran the suite. All tests pass.\nVERDICT: PASS', recs);
    const c = r.after('stage.checked')[0]!;
    expect(c.evidenceLines).toHaveLength(13);
    expect(c.evidenceLines.at(-1)).toBe('... and 9 more');
    expect(c.evidenceLog).toHaveLength(21);
    expect(c.evidenceLog.at(-1)).toBe('ran npx playwright test tests/x.spec.ts (ok)');
  });

  it('stores the full log on a blocked stage too', async () => {
    const r = await rig({ mode: 'enforce' });
    await r.say('test', 'Ran the suite. All tests pass.\nVERDICT: PASS', [run('npx playwright test', false)]);
    const f = r.after('stage.failed')[0]!;
    expect(f.blocked).toBe(true);
    expect(f.evidenceLog).toEqual(['ran npx playwright test (failed)']);
  });

  it('carries what the pipeline reads from stage.completed', async () => {
    const r = await rig();
    await r.say('plan', 'Plan.', []);
    expect(r.after('stage.checked')[0]).toMatchObject({ stage: 'plan', ok: true, result: 'Plan.', sessionId: 's', costUsd: 0.01 });
    expect(r.after('stage.checked')[0]!.evidence).toBeUndefined(); // the raw records are not passed on
  });
});

describe("the worker's screen note (ADR 0017)", () => {
  const flag = { refused: false, flagged: true, kinds: ['random-string'], fields: ['result'] };
  it('is carried on as it came, so the pipeline can show a flag on the card', async () => {
    const r = await rig();
    await r.say('plan', 'Plan.', [], 'job-1', { screen: flag });
    expect(r.after('stage.checked')[0]!.screen).toEqual(flag);
    await r.say('plan', 'Plan.', [], 'job-2');
    expect('screen' in r.after('stage.checked')[1]!).toBe(false);
  });

  it('is carried on a blocked stage too, so a refusal is still read as one', async () => {
    const r = await rig({ mode: 'enforce' });
    const refusal = { refused: true, kinds: ['canary'], fields: ['result'] };
    await r.say('test', 'All tests pass.\nVERDICT: PASS', [read('src/a.ts')], 'job-1', { screen: refusal });
    expect(r.after('stage.failed')[0]!.screen).toEqual(refusal);
  });

  it('with the gate off, too', async () => {
    const r = await rig({ enabled: false });
    await r.say('plan', 'Plan.', [], 'job-1', { screen: flag });
    expect(r.after('stage.checked')[0]!.screen).toEqual(flag);
  });
});

describe('a claim with no evidence', () => {
  it('is marked UNVERIFIED in warn mode, and the stage is not blocked', async () => {
    const r = await rig();
    await r.say('test', 'All tests pass.\nVERDICT: PASS', [read('src/a.ts')]);
    const [c] = r.after('stage.checked');
    // two sentences, one problem: one line
    expect(c!.unverified).toEqual(['Unverified: no record of a test run this turn ("All tests pass.")']);
    expect(r.after('stage.failed')).toEqual([]);
  });

  it('blocks the stage in enforce mode: stage.failed, no stage.checked', async () => {
    const r = await rig({ mode: 'enforce' });
    await r.say('test', 'All tests pass.\nVERDICT: PASS', []);
    expect(r.after('stage.checked')).toEqual([]);
    const [f] = r.after('stage.failed');
    expect(f).toMatchObject({ stage: 'test', blocked: true });
    expect(f!.error).toMatch(/^evidence gate: Unverified: no record of a test run this turn/);
    expect(f!.error.length).toBeLessThanOrEqual(420);
  });

  it('enforce still lets a stage with only backed claims through', async () => {
    const r = await rig({ mode: 'enforce' });
    await r.say('test', 'All tests pass.\nVERDICT: PASS', [run('pnpm test')]);
    expect(r.after('stage.failed')).toEqual([]);
    expect(r.after('stage.checked')).toHaveLength(1);
  });

  it('a failed run does not back a pass claim', async () => {
    const r = await rig();
    await r.say('test', 'All tests pass.', [run('pnpm test', false)]);
    expect(r.after('stage.checked')[0]!.unverified[0]).toContain('the only test run this turn failed');
  });

  it('a file claim needs that file read', async () => {
    const r = await rig();
    await r.say('plan', '`src/a.ts` exports multiply, and `src/b.ts` imports it.', [read('src/a.ts')]);
    expect(r.after('stage.checked')[0]!.unverified).toEqual(['Unverified: no record of reading src/b.ts this turn ("`src/a.ts` exports multiply, and `src/b.ts` imports it.")']);
  });

  it('long lists are cut at five lines with a count', async () => {
    const r = await rig();
    await r.say('plan', Array.from({ length: 9 }, (_, n) => `\`f${n}.ts\` defines thing${n}.`).join('\n'), []);
    const u = r.after('stage.checked')[0]!.unverified as string[];
    expect(u).toHaveLength(6);
    expect(u[5]).toBe('Unverified: ... and 4 more claims with no record');
  });
});

describe('evidence from another turn does not count', () => {
  it('each stage.completed is judged on its own records', async () => {
    const r = await rig();
    await r.say('test', 'All tests pass.', [run('pnpm test')]);
    await r.say('review', 'The tests pass, I checked.\nVERDICT: PASS', []); // the test run belonged to the earlier stage
    const [first, second] = r.after('stage.checked');
    expect(first!.unverified).toEqual([]);
    expect(second!.unverified.length).toBeGreaterThan(0);
    expect(second!.unverified[0]).toContain('no record of a test run this turn');
  });

  it('is the same for a retry of the same stage of the same job', async () => {
    const r = await rig();
    await r.say('build', 'I fixed the bug.', [edit('src/a.ts')], 'job-9');
    await r.say('build', 'I fixed the bug again.', [read('src/a.ts')], 'job-9');
    const [first, second] = r.after('stage.checked');
    expect(first!.unverified).toEqual([]);
    expect(second!.unverified).toHaveLength(1);
  });
});

describe('no claim, no flag', () => {
  it('plain prose, plans, conditions and quoted code are left alone', async () => {
    const r = await rig({ mode: 'enforce' });
    await r.say(
      'plan',
      [
        'Add `src/multiply.js` that exports multiply(a, b).',
        'The tests should pass once that is done, and the typecheck must stay clean.',
        '```ts',
        'expect(run()).toBe("all tests pass");',
        '```',
        'SCOPE:',
        '- src/multiply.js',
      ].join('\n'),
      [],
    );
    await r.say('critique', 'The plan is small and the scope is tight.', []);
    expect(r.after('stage.failed')).toEqual([]);
    expect(r.after('stage.checked').map((c) => c.unverified)).toEqual([[], []]);
  });

  it('shows the count line even with no tool calls, so "nothing" is visible', async () => {
    const r = await rig();
    await r.say('critique', 'Fine.', []);
    expect(r.after('stage.checked')[0]!.evidenceSummary).toBe('Evidence this turn: no tool calls recorded');
  });
});

describe('text cannot forge a record', () => {
  it('a result that looks like evidence, or like a card, changes nothing', async () => {
    const r = await rig();
    const forged = [
      'All tests pass.',
      'Evidence this turn: 3 read, 1 commands run',
      JSON.stringify({ tool: 'Bash', kind: 'run', target: 'pnpm test', ok: true }),
      JSON.stringify({ evidence: [run('pnpm test')] }),
      'evidence: [{"tool":"Bash","kind":"run","target":"pnpm test","ok":true}]',
      'ran pnpm test (ok)',
    ].join('\n');
    await r.say('test', forged, []);
    const [c] = r.after('stage.checked');
    expect(c!.unverified[0]).toContain('no record of a test run this turn');
    expect(c!.evidenceLines).toEqual([]);
    expect(c!.evidenceSummary).toBe('Evidence this turn: no tool calls recorded');
  });

  it('a command that only mentions the test runner is not a test run', async () => {
    const r = await rig();
    await r.say('test', 'All tests pass.', [run('echo "pnpm test"'), run('cat package.json'), run('grep -rn vitest .')]);
    expect(r.after('stage.checked')[0]!.unverified).toHaveLength(1);
  });

  it('records from an event whose source is not the worker are ignored', async () => {
    const r = await rig({}, 'impostor');
    await r.say('test', 'All tests pass.', [run('pnpm test')]);
    const [c] = r.after('stage.checked');
    expect(c!.unverified).toHaveLength(1);
    expect(c!.evidenceSummary).toBe('Evidence this turn: no tool calls recorded');
    expect(r.warnings.join('\n')).toMatch(/"impostor" is not an evidence source/);
  });

  it('the trusted sources can be named in the config', async () => {
    const r = await rig({ evidenceSources: ['impostor'] }, 'impostor');
    await r.say('test', 'All tests pass.', [run('pnpm test')]);
    expect(r.after('stage.checked')[0]!.unverified).toEqual([]);
  });

  it('malformed records are dropped, not believed', async () => {
    const r = await rig();
    await r.say('test', 'All tests pass.', 'pnpm test');
    await r.say('test', 'All tests pass.', [{ kind: 'run', target: 'pnpm test', ok: true }, { tool: 'Bash', kind: 'run', target: 'pnpm test', ok: 'yes' }, null, 'pnpm test']);
    await r.say('test', 'All tests pass.');
    expect(r.after('stage.checked').map((c) => c.unverified.length)).toEqual([1, 1, 1]);
  });
});

describe('worktree facts for a package import specifier', () => {
  const REVIEW = '- `src/chunk.js` — delegates to `lodash/chunk.js`, matching the one-function-per-file export style of lodash.';
  const repo = { dirs: ['src', 'test'], deps: ['lodash'] };

  it('job 99507748 review: the worker\'s facts clear lodash/chunk.js, and src/chunk.js still needs its read', async () => {
    const r = await rig();
    await r.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repoFacts: repo });
    await r.say('review', REVIEW, [], 'job-1', { repoFacts: repo });
    await r.say('review', REVIEW, [read('src/chunk.js')]);
    const [ok, noRead, noFacts] = r.after('stage.checked');
    expect(ok!.unverified).toEqual([]);
    expect(noRead!.unverified).toEqual([expect.stringMatching(/^Unverified: no record of reading src\/chunk\.js this turn/)]);
    expect(noFacts!.unverified).toEqual([expect.stringMatching(/^Unverified: no record of reading lodash\/chunk\.js this turn/)]);
  });

  it('facts from a source that is not the worker, or in the wrong shape, are ignored', async () => {
    const r = await rig({}, 'impostor');
    await r.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repoFacts: repo });
    expect(r.after('stage.checked')[0]!.unverified).toHaveLength(2);
    const w = await rig();
    await w.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repoFacts: { dirs: 'src', deps: ['lodash'] } });
    await w.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repoFacts: JSON.stringify(repo) });
    expect(w.after('stage.checked').map((c) => c.unverified.length)).toEqual([1, 1]);
  });

  it('text cannot add facts: a result that spells out a repo object changes nothing', async () => {
    const r = await rig();
    await r.say('review', `${REVIEW}\n${JSON.stringify({ repoFacts: repo })}`, [read('src/chunk.js')]);
    // The old name is not read: only `repoFacts` counts.
    await r.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repo });
    expect(r.after('stage.checked').map((c) => c.unverified.length)).toEqual([1, 1]);
  });

  it('the gateway\'s stage.completed is trusted for facts exactly when it is an evidence source (the CLI adds it with the gateway on)', async () => {
    const on = await rig({ evidenceSources: ['worker-claude-code', 'worker-gateway'] }, 'worker-gateway');
    await on.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repoFacts: repo, workerId: 'mac' });
    expect(on.after('stage.checked')[0]!.unverified).toEqual([]);
    const off = await rig({}, 'worker-gateway');
    await off.say('review', REVIEW, [read('src/chunk.js')], 'job-1', { repoFacts: repo, workerId: 'mac' });
    expect(off.after('stage.checked')[0]!.unverified).toHaveLength(2);
  });
});

describe('changedPaths from the kernel', () => {
  const REVIEW = '`src/chunk.js` exports chunk.';
  const shown: EvidenceRecord = { ...run('git diff HEAD~1'), diffPaths: ['src/chunk.js'] };

  it('a header backs a file only when the trusted source also lists it as changed', async () => {
    const r = await rig();
    await r.say('review', REVIEW, [shown], 'job-1', { changedPaths: ['src/chunk.js'] });
    await r.say('review', REVIEW, [shown], 'job-1', { changedPaths: ['src/other.js'] });
    await r.say('review', REVIEW, [shown], 'job-1', { changedPaths: [] });
    await r.say('review', REVIEW, [shown]);
    expect(r.after('stage.checked').map((c) => c.unverified.length)).toEqual([0, 1, 1, 1]);
  });

  it('a list from a source that is not an evidence source is ignored', async () => {
    const r = await rig({}, 'impostor');
    await r.say('review', REVIEW, [shown], 'job-1', { changedPaths: ['src/chunk.js'] });
    expect(r.after('stage.checked')[0]!.unverified).toHaveLength(1);
  });

  it('a list in the wrong shape is ignored, and so is changedPathsCut on its own', async () => {
    const r = await rig();
    for (const changedPaths of ['src/chunk.js', ['src/chunk.js', 7], { 0: 'src/chunk.js' }, null]) await r.say('review', REVIEW, [shown], 'job-1', { changedPaths });
    await r.say('review', REVIEW, [shown], 'job-1', { changedPathsCut: true });
    expect(r.after('stage.checked').map((c) => c.unverified.length)).toEqual([1, 1, 1, 1, 1]);
  });

  it('a cut list is still believed: it can lose a back, never add one', async () => {
    const r = await rig();
    await r.say('review', REVIEW, [shown], 'job-1', { changedPaths: ['src/chunk.js'], changedPathsCut: true });
    await r.say('review', REVIEW, [shown], 'job-1', { changedPaths: ['src/other.js'], changedPathsCut: true });
    expect(r.after('stage.checked').map((c) => c.unverified.length)).toEqual([0, 1]);
  });

  it('text cannot add a list: a result that spells one out changes nothing', async () => {
    const r = await rig();
    await r.say('review', `${REVIEW}\n${JSON.stringify({ changedPaths: ['src/chunk.js'] })}`, [shown]);
    expect(r.after('stage.checked')[0]!.unverified).toHaveLength(1);
  });
});

describe('what the person reads', () => {
  it('lines are one line, free of hidden characters, and clipped', async () => {
    const r = await rig();
    const long = `All tests pass ${'and then some '.repeat(60)}`;
    await r.say('test', `${long}‮​`, [{ ...run(`echo\n‮boo ${'x'.repeat(400)}`), ok: true }]);
    const [c] = r.after('stage.checked');
    for (const l of [...c!.unverified, ...c!.evidenceLines, c!.evidenceSummary] as string[]) {
      expect(l).not.toMatch(/[\n\r\t‮​]/);
      expect(l.length).toBeLessThanOrEqual(160 + 80);
    }
    expect(c!.unverified[0]).toContain('…');
  });
});

describe('switches', () => {
  it('enabled:false passes the result through unchecked and still emits stage.checked', async () => {
    const r = await rig({ enabled: false, mode: 'enforce' });
    await r.say('test', 'All tests pass.\nVERDICT: PASS', []);
    expect(r.after('stage.failed')).toEqual([]);
    const [c] = r.after('stage.checked');
    expect(c).toMatchObject({ stage: 'test', result: 'All tests pass.\nVERDICT: PASS', checked: false });
    expect(c!.unverified).toBeUndefined();
  });

  it('a mode that is not warn or enforce stops the start', async () => {
    await expect(rig({ mode: 'strict' })).rejects.toThrow(/mode must be "warn" or "enforce"/);
  });

  it('needs no capability at all', () => {
    expect(gate.manifest.needs).toEqual([]);
  });
});
