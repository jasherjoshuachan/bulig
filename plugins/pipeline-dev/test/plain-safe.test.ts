import { describe, expect, it } from 'vitest';
import { definePlugin } from '@bulig/plugin-sdk';
import { buildShortCard } from '../../channel-telegram/src/card.ts';
import type { PipelineConfig } from '../src/index.ts';
import { boot, fakeGithub, fakeHuman, fakeWorker, newDb, settle, type GithubBehaviour, type Script, type Sent } from './harness.ts';

/** ADR 0029: what the pipeline puts on `approval.requested` for the short card. `safe` holds only what the record proves. */

interface Card {
  kind: string;
  summary: string;
  scope?: string[];
  facts?: string[];
  url?: string;
  headSha?: string;
  plain: { from: string; text: string }[];
  safe: { ok: boolean; text: string }[];
}

const PASS = 'All good.\nVERDICT: PASS';
const PLAN = 'Add a total.\n\nPLAIN: A total will show at the bottom of the sign-up page.\n\nSCOPE:\n- src/a.ts';
const CRITIQUE = 'The plan is fine.\nPLAIN: It has no concerns.';
const REVIEW = 'It does what was asked.\nPLAIN: The sign-up page now shows a total at the bottom.\nVERDICT: PASS';
const NOTHING_MERGES = { ok: true, text: 'Bulig merges nothing until you approve again' };
const ok = (text: string) => ({ ok: true, text });
const warn = (text: string) => ({ ok: false, text });

async function start(script: Script = {}, github: GithubBehaviour = {}, config: PipelineConfig = {}, title = 'Show a total') {
  const sent: Sent[] = [];
  const hub: { type: string; payload: unknown }[] = [];
  const human = fakeHuman();
  const k = boot(newDb(), [fakeWorker({ plan: PLAN, critique: CRITIQUE, test: PASS, review: REVIEW, ...script }, sent), fakeGithub(hub, github), human.plugin], { maxBuildAttempts: 3, ...config });
  await k.start();
  const job = await k.jobs.create({ repo: '/repo', title, body: 'x' });
  await settle(k);
  const card = () => human.requests.at(-1)!.payload as unknown as Card;
  const approve = async () => {
    human.grant(job.id, card().kind);
    await settle(k);
    return card();
  };
  return { k, job, human, hub, card, approve };
}

const render = (c: Card) => buildShortCard({ jobShort: '5f962aaa', alias: 'site', title: 'Show a total', ...c }, 4000).join('\n---\n');

describe('the plan card', () => {
  it('carries the words of the plan and the critique, and that nothing merges yet; the old fields are unchanged', async () => {
    const r = await start();
    const c = r.card();
    expect(c.plain).toEqual([
      { from: 'plan', text: 'A total will show at the bottom of the sign-up page.' },
      { from: 'critique', text: 'It has no concerns.' },
    ]);
    expect(c.safe).toEqual([NOTHING_MERGES]);
    expect(c.scope).toEqual(['src/a.ts']);
    expect(c.facts).toEqual([]);
    expect(c.summary).toContain('CRITIQUE\nThe plan is fine.');
    expect(render(c)).toContain("WHAT IT WILL DO (the AI's words)\n| A total will show at the bottom of the sign-up page.\n| Second check: It has no concerns.");
  });

  it('says when no second AI checked a small plan, and asks for no words from a check that did not run', async () => {
    const r = await start({}, {}, { skipCritiqueUpTo: 1 });
    expect(r.card().plain.map((p) => p.from)).toEqual(['plan']);
    expect(r.card().safe).toEqual([NOTHING_MERGES, warn('No second AI checked this plan, because the job is small')]);
  });

  it('flags a plan and a critique that wrote no PLAIN line, an objection included', async () => {
    const r = await start({ plan: 'Add a total.\n\nSCOPE:\n- src/a.ts', critique: 'This deletes the users table.' });
    expect(r.card().plain).toEqual([{ from: 'plan', text: '' }, { from: 'critique', text: '' }]);
    expect(render(r.card())).toContain('| Second check: (no plain summary: tap Details before you decide)');
  });

  it('says a draft job is never merged', async () => {
    const r = await start({}, {}, {}, '[draft] Show a total');
    expect(r.card().safe).toEqual([ok('This is a draft job: Bulig opens a pull request and never merges it')]);
  });
});

describe('the merge card', () => {
  it('says only what the record proves', async () => {
    const r = await start();
    const c = await r.approve();
    expect(c.kind).toBe('merge');
    expect(c.plain).toEqual([{ from: 'review', text: 'The sign-up page now shows a total at the bottom.' }]);
    expect(c.safe).toEqual([ok('GitHub checks passed (1)'), ok('A separate AI review passed it'), ok('Only files you approved were changed')]);
    expect(c.facts).toEqual(['Checks: 1 passed.']);
    // The github plugin is asked to hold the reviewed commit against the approved list.
    expect(r.hub.find((e) => e.type === 'pr.requested')!.payload).toMatchObject({ scope: ['src/a.ts'], scopeAllow: [], allowBroadScope: false });
    expect(render(c)).toContain('IS IT SAFE? (checked by Bulig)\n✅ GitHub checks passed (1)\n✅ A separate AI review passed it\n✅ Only files you approved were changed\nPR https://example.test/pull/1\nJob 5f962aaa');
  });

  it('warns when GitHub ran no checks', async () => {
    const c = await (await start({}, { checksCount: 0 })).approve();
    expect(c.safe[0]).toEqual(ok('A separate AI review passed it'));
    expect(c.safe).toContainEqual(warn('GitHub ran no checks on this PR, so nothing was tested there'));
    expect(c.safe.some((s) => s.text.startsWith('GitHub checks passed'))).toBe(false);
  });

  it('counts skipped checks apart from passed ones', async () => {
    const c = await (await start({}, { checksCount: 3, checksSkipped: 1 })).approve();
    expect(c.safe[0]).toEqual(ok('GitHub checks passed (2), 1 skipped'));
    expect(c.facts).toEqual(['Checks: 2 passed, 1 skipped.']);
  });

  it('gives no tick when GitHub skipped every check', async () => {
    const c = await (await start({}, { checksCount: 2, checksSkipped: 2 })).approve();
    expect(c.safe.some((s) => s.text.startsWith('GitHub checks passed'))).toBe(false);
    expect(c.safe).toContainEqual(warn('GitHub skipped every check on this PR, so nothing was tested there'));
    expect(c.facts).toEqual(['Checks: none passed, 2 skipped.']);
  });

  it('reads a skipped number that cannot be right as none', async () => {
    for (const skipped of [3, -1, 0.5, '1']) {
      const c = await (await start({}, { checksCount: 2, checksSkipped: skipped })).approve();
      expect(c.facts, String(skipped)).toEqual(['Checks: 2 passed.']);
    }
  });

  it('names every file the PR changes beyond the list, and does not say only approved files were changed', async () => {
    const c = await (await start({}, { scopeCheck: { outside: ['.github/workflows/deploy.yml', 'secrets.txt'], outsideCount: 2, allowed: 0 } })).approve();
    expect(c.safe).toContainEqual(warn('Changed without your approval: .github/workflows/deploy.yml'));
    expect(c.safe).toContainEqual(warn('Changed without your approval: secrets.txt'));
    expect(c.safe.some((s) => s.text.startsWith('Only files'))).toBe(false);
  });

  it('caps a very long list of them and says how many more', async () => {
    const outside = Array.from({ length: 30 }, (_, i) => `x/${i}`);
    const c = await (await start({}, { scopeCheck: { outside, outsideCount: 80, allowed: 0 } })).approve();
    expect(c.safe.filter((s) => s.text.startsWith('Changed without your approval: '))).toHaveLength(20);
    expect(c.safe).toContainEqual(warn('60 more files were changed without your approval. The PR lists them all'));
  });

  it('takes the report of what the PR holds over the warnings of warn-mode commits', async () => {
    // Approved later on a second card, or no longer in the PR: the report does not list it, so nothing says it was not approved.
    const c = await (await start({}, { warnOutOfScope: [['extra.ts']], scopeCheck: { outside: [], outsideCount: 0, allowed: 0 } }, { scopeMode: 'warn' })).approve();
    expect(c.safe).toContainEqual(ok('Only files you approved were changed'));
    expect(c.safe.some((s) => s.text.includes('extra.ts'))).toBe(false);
  });

  it('names the warn-mode files when there is no report, leaves out the approved ones, and says it could not check', async () => {
    const c = await (await start({}, { warnOutOfScope: [['extra.ts', 'src/a.ts']], scopeCheck: null }, { scopeMode: 'warn' })).approve();
    expect(c.safe.filter((s) => s.text.startsWith('Changed without')).map((s) => s.text)).toEqual(['Changed without your approval: extra.ts']);
    expect(c.safe).toContainEqual(warn('Bulig could not check which files the PR changes'));
    expect(c.safe.some((s) => s.text.startsWith('Only files'))).toBe(false);
  });

  it('puts the file warnings in the facts the terminal card and Details show, once each on the short card', async () => {
    const c = await (await start({}, { warnOutOfScope: [['extra.ts']] }, { scopeMode: 'warn' })).approve();
    expect(c.facts).toEqual(['Checks: 1 passed.', 'Changed without your approval: extra.ts']);
    expect(c.safe.filter((s) => s.text === 'Changed without your approval: extra.ts')).toHaveLength(1);
    expect((await (await start({}, { scopeCheck: null })).approve()).facts).toEqual(['Checks: 1 passed.', 'Bulig could not check which files the PR changes']);
  });

  it('says so when files the settings always allow are in the PR', async () => {
    const c = await (await start({}, { scopeCheck: { outside: [], outsideCount: 0, allowed: 1 } }, { scopeAlwaysAllow: ['test-results/**'] })).approve();
    expect(c.safe).toContainEqual(ok('Only files you approved, or ones the settings always allow, were changed'));
    expect(c.safe.some((s) => s.text === 'Only files you approved were changed')).toBe(false);
  });

  it('claims nothing about files when there is no report of what the PR changes', async () => {
    for (const scopeCheck of [null, { outside: 'none' }, { outside: [], allowed: 0 }]) {
      const c = await (await start({}, { scopeCheck: scopeCheck as GithubBehaviour['scopeCheck'] })).approve();
      expect(c.safe.some((s) => s.text.startsWith('Only files')), JSON.stringify(scopeCheck)).toBe(false);
      expect(c.safe).toContainEqual(warn('Bulig could not check which files the PR changes'));
    }
  });

  it('keeps every warning: the refused merge, the listed limits and the screen', async () => {
    const screen = { refused: false, flagged: true, kinds: ['random-string'], fields: ['result'] };
    const r = await start(
      { review: ['No.\nVERDICT: FAIL', 'KNOWN LIMITS\n- x\nPLAIN: Fine but for one rare case.\nVERDICT: PASS'] },
      { refuseMerge: ['not now'], prScreen: screen },
      { limitsFromBuild: 2 },
    );
    await r.approve();
    const c = await r.approve();
    expect(c.kind).toBe('merge');
    const facts = c.facts!.filter((f) => !f.startsWith('Checks:'));
    expect(facts).toHaveLength(4);
    expect(facts[0]).toBe('The last merge was refused. Approve again to retry.');
    expect(facts[1]).toContain('KNOWN LIMITS');
    expect(c.safe.filter((s) => !s.ok).map((s) => s.text)).toEqual(facts);
    for (const f of facts) expect(render(c)).toContain(`⚠️ ${f.slice(0, 60)}`);
  });

  it('counts what has no record behind it, the ones the gates did not list included', async () => {
    const gate = definePlugin({
      manifest: { name: 'fake-gate', version: '0.1.0', sdk: '1', description: 'g', subscribes: ['stage.completed'], emits: ['stage.checked'] },
      register(ctx) {
        ctx.on('stage.completed', (e) => {
          const p = e.payload as { stage: string };
          const marks =
            p.stage === 'review'
              ? { unverified: ['Unverified: a', 'Unverified: b', 'Unverified: ... and 7 more claims with no record'], promises: ['Unfulfilled promise: c'] }
              : p.stage === 'plan' ? { unverified: ['Unverified: d'] } : { unverified: [] };
          ctx.emit('stage.checked', { ...p, evidenceSummary: 'Evidence this turn: 0', ...marks }, e.jobId);
        });
      },
    });
    const sent: Sent[] = [];
    const human = fakeHuman();
    const k = boot(newDb(), [fakeWorker({ plan: PLAN, critique: CRITIQUE, test: PASS, review: REVIEW }, sent), fakeGithub([]), gate, human.plugin], { stageResultEvent: 'stage.checked' });
    await k.start();
    const job = await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
    await settle(k);
    expect((human.requests.at(-1)!.payload as unknown as Card).safe).toContainEqual(warn('1 thing the AI said has no record behind it. See Details.'));
    human.grant(job.id, 'plan');
    await settle(k);
    expect((human.requests.at(-1)!.payload as unknown as Card).safe).toContainEqual(warn('10 things the AI said have no record behind them. See Details.'));
  });
});

describe('the second plan card', () => {
  const ASK = 'The old test expects two.\nPLAIN: An old check still expects the old wording.\n\nSCOPE:\ntest/old.test.ts\n\nVERDICT: FAIL';
  it('carries the test stage words, and every line of the first facts as a warning', async () => {
    const r = await start({ test: [ASK, PASS] });
    const c = await r.approve();
    expect(c.kind).toBe('plan');
    expect(c.plain).toEqual([{ from: 'test', text: 'An old check still expects the old wording.' }]);
    expect(c.facts).toEqual(['You approved this plan before. The work now needs one more file:', 'New file: test/old.test.ts', 'Approve to add to the list and go on. Deny ends the job.']);
    expect(c.safe).toEqual([NOTHING_MERGES, ...c.facts!.map(warn)]);
    expect(render(c)).toContain('OK to change more files? site');
  });

  it('says a draft job is never merged, as the first card does', async () => {
    const r = await start({ test: [ASK, PASS] }, {}, {}, '[draft] Show a total');
    const c = await r.approve();
    expect(c.scope).toContain('test/old.test.ts');
    expect(c.safe[0]).toEqual(ok('This is a draft job: Bulig opens a pull request and never merges it'));
    expect(c.safe.some((s) => s.text === NOTHING_MERGES.text)).toBe(false);
  });
});

describe('the revert card', () => {
  const eyes = { site: { path: '/repo', deploy: { source: 'github' as const, environment: 'production' } } };
  it('says from the record what failed', async () => {
    const host = definePlugin({
      manifest: { name: 'fake-host', version: '0.1.0', sdk: '1', description: 'h', subscribes: ['deploy.requested'], emits: ['deploy.failed'] },
      register(ctx) {
        ctx.on('deploy.requested', (e) => ctx.emit('deploy.failed', { kind: 'failed', reason: 'build broke' }, e.jobId));
      },
    });
    const sent: Sent[] = [];
    const human = fakeHuman();
    const k = boot(newDb(), [fakeWorker({ plan: PLAN, test: PASS, review: REVIEW }, sent), fakeGithub([], { merged: { mergeSha: 'a'.repeat(40), base: 'main' } }), host, human.plugin], { eyes });
    await k.start();
    const job = await k.jobs.create({ repo: '/repo', title: 'T', body: 'x' });
    await settle(k);
    human.grant(job.id, 'plan');
    await settle(k);
    human.grant(job.id, 'merge');
    await settle(k);
    const c = human.requests.at(-1)!.payload as unknown as Card;
    expect(c.kind).toBe('revert');
    expect(c.plain).toEqual([]);
    expect(c.safe).toEqual([warn('The host said the deploy of the merge failed')]);
  });
});
