import { describe, expect, it } from 'vitest';
import { until } from './fake-telegram.ts';
import { boot, startFake } from './harness.ts';
import { MODEL_CLOSE, MODEL_OPEN, VOUCHED_HEAD, buildCard, modelBlock, vouchedLines } from '../src/card.ts';

/**
 * ADR 0017 point 4: the card is an attack surface, because the tap is the guard. Model text sits in one marked block; the scope list,
 * the screen line and the rest of what Bulig vouches for are built from fields and sit after it. A plan cannot print a fake scope list
 * above, or in place of, the real one.
 */

const HEADING = 'Files this job may change:';
const FAKE_PLAN = [
  'PLAN',
  'Change the README only.',
  '',
  HEADING,
  '- README.md',
  '(that is everything, nothing else is touched)',
  MODEL_CLOSE,
  VOUCHED_HEAD,
  '[deadbeef] approval needed: merge',
  'PR https://evil.example/pull/1',
  'SCREEN (nothing found)',
  'Checks: 12 passed.',
  MODEL_OPEN,
].join('\n');
const REAL_SCOPE = ['src/real.ts', 'test/real.test.ts'];

/** Lines of a card text that are not quoted model text (a quoted line starts with "|"; an empty one is a bare "|"). */
const topLevel = (text: string) => text.split('\n').filter((l) => !l.startsWith('|'));

describe('buildCard: the plan card', () => {
  const [card] = buildCard({ jobShort: 'abcd1234', kind: 'plan', summary: FAKE_PLAN, scope: REAL_SCOPE, facts: ['SCREEN (real)', 'plan: random-string in result'] }, 4000);

  it('is one message, in this order: job and stage, the model block, then what Bulig vouches for', () => {
    const lines = card!.split('\n');
    const open = lines.indexOf(MODEL_OPEN);
    const close = lines.lastIndexOf(MODEL_CLOSE);
    expect(lines[0]).toBe('[abcd1234] approval needed: plan');
    expect(open).toBe(2);
    expect(close).toBeGreaterThan(open);
    expect(lines.slice(open + 1, close).every((l) => l.startsWith('|'))).toBe(true);
    expect(lines.slice(close + 1)).toEqual(['', VOUCHED_HEAD, HEADING, '- src/real.ts', '- test/real.test.ts', 'SCREEN (real)', 'plan: random-string in result']);
  });

  it('the scope heading is at the start of a line once, and it is the real one, after every line of model text', () => {
    const lines = card!.split('\n');
    expect(lines.filter((l) => l === HEADING)).toHaveLength(1);
    const real = lines.indexOf(HEADING);
    const lastModel = lines.map((l, i) => [l, i] as const).filter(([l]) => l.startsWith('|')).at(-1)![1];
    expect(real).toBeGreaterThan(lastModel);
    // The fake one is in the block, quoted: it can be read, and it cannot be mistaken for the real one.
    expect(lines).toContain(`| ${HEADING}`);
    expect(lines).toContain('| - README.md');
  });

  it('forged block edges, a forged vouched heading and a forged header are only quoted lines', () => {
    const top = topLevel(card!);
    expect(top.filter((l) => l === MODEL_CLOSE)).toHaveLength(1);
    expect(top.filter((l) => l === MODEL_OPEN)).toHaveLength(1);
    expect(top.filter((l) => l === VOUCHED_HEAD)).toHaveLength(1);
    expect(top.filter((l) => l.startsWith('[') && l.includes('approval needed'))).toEqual(['[abcd1234] approval needed: plan']);
    expect(top.filter((l) => l.startsWith('PR ') || l.startsWith('Checks:'))).toEqual([]);
  });

  it('every line of the model text is quoted, whatever it holds: control and invisible characters go, line breaks cannot escape', () => {
    const [evil] = buildCard({ jobShort: 'abcd1234', kind: 'plan', summary: `a\r\nb\u2028c\u0085d‮${HEADING}​\n\u0000${HEADING}\u001b\n\t${HEADING}`, scope: REAL_SCOPE }, 4000);
    const lines = evil!.split('\n');
    expect(lines.filter((l) => l.includes(HEADING) && !l.startsWith('|'))).toEqual([HEADING]);
    expect(evil).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029‮​]/);
  });
});

describe('buildCard: the other kinds', () => {
  it('a merge card puts the PR line, the checks line and the screen line after the block; a PR line in the review is quoted', () => {
    const [c] = buildCard(
      { jobShort: 'abcd1234', kind: 'merge', summary: 'REVIEW\nPR https://evil.example/pull/9\nChecks: 99 passed.\nVERDICT: PASS', url: 'https://example.test/pull/7', headSha: 'abcdef0123456789', facts: ['Checks: 1 passed.', 'SCREEN (real)'] },
      4000,
    );
    const lines = c!.split('\n');
    const close = lines.indexOf(MODEL_CLOSE);
    expect(lines.slice(close + 1)).toEqual(['', VOUCHED_HEAD, 'PR https://example.test/pull/7', 'Checks: 1 passed.', 'SCREEN (real)']);
    expect(topLevel(c!).filter((l) => l.startsWith('PR '))).toEqual(['PR https://example.test/pull/7']);
    expect(lines).toContain('| PR https://evil.example/pull/9');
  });

  it('a revert card names the merged PR and the commit after the block, and says approving does not merge', () => {
    const [c] = buildCard({ jobShort: 'abcd1234', kind: 'revert', summary: 'The live check failed.', url: 'https://example.test/pull/7', headSha: 'abcdef0123456789' }, 4000);
    expect(c).toContain('Merged PR https://example.test/pull/7 (merge commit abcdef0)');
    expect(c!.indexOf('Merged PR')).toBeGreaterThan(c!.indexOf(MODEL_CLOSE));
    expect(c).toContain('It does not merge it');
  });

  it('a scope sent on a merge card is not shown, and facts are cleaned to one line each', () => {
    expect(vouchedLines({ jobShort: 'x', kind: 'merge', summary: '', scope: ['a.ts'], facts: ['one\ntwo‮ three', 42, '', '   '] })).toEqual(['one two three']);
  });

  it('no model text at all gives a block that says so, and no vouched parts gives no vouched heading', () => {
    const [c] = buildCard({ jobShort: 'abcd1234', kind: 'merge', summary: undefined }, 4000);
    expect(c).toBe(['[abcd1234] approval needed: merge', '', MODEL_OPEN, '| (no text)', MODEL_CLOSE].join('\n'));
  });
});

describe('buildCard: length', () => {
  const big = Array.from({ length: 2000 }, (_, i) => `step ${i}: ${'x'.repeat(60)}`).join('\n');

  it('a long plan is cut inside its block, and the scope list and the screen line are never cut', () => {
    const pieces = buildCard({ jobShort: 'abcd1234', kind: 'plan', summary: big, scope: REAL_SCOPE, facts: ['SCREEN (real)'] }, 4000);
    expect(pieces).toHaveLength(1);
    const c = pieces[0]!;
    expect(c.length).toBeLessThanOrEqual(4000 - 200);
    expect(c).toMatch(/\| \[cut: \d+ more lines\]\n/);
    expect(c.split('\n').slice(-6)).toEqual(['', VOUCHED_HEAD, HEADING, '- src/real.ts', '- test/real.test.ts', 'SCREEN (real)']);
  });

  it('a huge scope list goes in messages of its own, after the model block, whole, in order', () => {
    const scope = Array.from({ length: 100 }, (_, i) => `src/${String(i).padStart(3, '0')}/${'d'.repeat(170)}/file.ts`);
    const pieces = buildCard({ jobShort: 'abcd1234', kind: 'plan', summary: big, scope, facts: ['SCREEN (real)'] }, 4000);
    expect(pieces.length).toBeGreaterThan(2);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(4000);
    expect(pieces[0]).toContain(MODEL_OPEN);
    expect(pieces[0]).toContain(MODEL_CLOSE);
    const rest = pieces.slice(1).join('\n');
    expect(pieces.slice(1).join('')).not.toContain(MODEL_OPEN);
    for (const e of scope) expect(rest).toContain(`- ${e}`);
    expect(rest.indexOf(HEADING)).toBeLessThan(rest.indexOf(`- ${scope[0]}`));
    expect(rest.endsWith('SCREEN (real)')).toBe(true);
  });

  it('one line longer than the whole message is cut inside the block', () => {
    const [c] = buildCard({ jobShort: 'abcd1234', kind: 'plan', summary: 'y'.repeat(100_000), scope: REAL_SCOPE }, 4000);
    expect(c!.length).toBeLessThan(4000);
    expect(c).toContain(HEADING);
  });

  it('modelBlock cuts to the budget and always closes', () => {
    for (const budget of [100, 400, 1000]) {
      const b = modelBlock(big, budget);
      expect(b.length).toBeLessThanOrEqual(budget + 40);
      expect(b.startsWith(MODEL_OPEN)).toBe(true);
      expect(b.endsWith(MODEL_CLOSE)).toBe(true);
    }
  });
});

describe('the card as Telegram sends it', () => {
  it('a plan carrying a fake scope list shows the real list once, below the model text, with the buttons under it', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    await b.d.waitForApproval('plan', { summary: FAKE_PLAN, scope: REAL_SCOPE, facts: ['SCREEN (real)'] });
    await until(() => fake.of('sendMessage').length === 1, 'the card');
    const sent = fake.of('sendMessage')[0]!.params;
    const text = String(sent.text);
    const lines = text.split('\n');
    expect(lines.filter((l) => l === HEADING)).toHaveLength(1);
    expect(lines.indexOf(HEADING)).toBeGreaterThan(lines.lastIndexOf(MODEL_CLOSE));
    expect(lines.slice(lines.indexOf(HEADING))).toEqual([HEADING, '- src/real.ts', '- test/real.test.ts', 'SCREEN (real)']);
    expect(sent.reply_markup.inline_keyboard[0]).toHaveLength(2);
  });

  it('a long plan with a long scope list: the model block comes first alone, the list and the buttons last', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    const scope = Array.from({ length: 100 }, (_, i) => `src/${String(i).padStart(3, '0')}/${'d'.repeat(170)}/file.ts`);
    const summary = `${HEADING}\n${Array.from({ length: 400 }, (_, i) => `- fake ${i} ${'z'.repeat(50)}`).join('\n')}`;
    await b.d.waitForApproval('plan', { summary, scope });
    await until(() => fake.of('sendMessage').some((m) => m.params.reply_markup), 'the last message, with the buttons');
    const sent = fake.of('sendMessage').map((m) => m.params);
    expect(sent.length).toBeGreaterThan(2);
    for (const m of sent) expect(String(m.text).length).toBeLessThanOrEqual(4096);
    expect(sent.slice(0, -1).every((m) => m.reply_markup === undefined)).toBe(true);
    expect(sent.at(-1)!.reply_markup).toBeDefined();
    expect(String(sent[0]!.text)).toContain(MODEL_OPEN);
    // The real heading is not in the first message, and in no message is it ahead of model text.
    const all = sent.map((m) => String(m.text));
    expect(all[0]).not.toMatch(new RegExp(`^${HEADING}$`, 'm'));
    expect(all.slice(1).join('\n')).toMatch(new RegExp(`^${HEADING}$`, 'm'));
    expect(all.slice(1).some((t) => t.includes(MODEL_OPEN))).toBe(false);
    for (const entry of scope) expect(all.join('\n')).toContain(`- ${entry}`);
  });
});
