import { describe, expect, it } from 'vitest';
import { until } from './fake-telegram.ts';
import { boot, CHAT, startFake, stageRef } from './harness.ts';
import { buildCard, buildShortCard, MISSING_PLAIN, type ShortCardInput } from '../src/card.ts';

/**
 * ADR 0029: the card a person who does not code reads. What changed (the model's words, every line starting with "| "), whether it is
 * safe (Bulig's own lines), and the buttons. The full card stays one tap away, behind Details.
 */

const URL = 'https://example.test/pull/7';
const PLAIN = 'The sign-up page now shows a total at the bottom.';
const merge = (over: Partial<ShortCardInput> = {}): ShortCardInput => ({
  jobShort: '5f962aaa',
  kind: 'merge',
  alias: 'site',
  title: 'Show a total on the sign-up page',
  plain: [{ from: 'review', text: PLAIN }],
  safe: [
    { ok: true, text: 'GitHub checks passed (1)' },
    { ok: true, text: 'A separate AI review passed it' },
  ],
  url: URL,
  ...over,
});
const one = (c: ShortCardInput): string => {
  const pieces = buildShortCard(c, 4000);
  expect(pieces).toHaveLength(1);
  return pieces[0]!;
};

describe('the short card, word for word', () => {
  it('merge', () => {
    expect(one(merge())).toBe(
      [
        'OK to merge? site',
        '"Show a total on the sign-up page"',
        '',
        "WHAT CHANGED (the AI's words)",
        `| ${PLAIN}`,
        '',
        'IS IT SAFE? (checked by Bulig)',
        '✅ GitHub checks passed (1)',
        '✅ A separate AI review passed it',
        `PR ${URL}`,
        'Job 5f962aaa',
      ].join('\n'),
    );
  });

  it('plan, with the second check and the whole list of files', () => {
    expect(
      one({
        jobShort: '5f962aaa',
        kind: 'plan',
        alias: 'site',
        title: 'Show a total on the sign-up page',
        plain: [
          { from: 'plan', text: 'A total will show at the bottom of the sign-up page.' },
          { from: 'critique', text: 'It has no concerns.' },
        ],
        safe: [{ ok: true, text: 'Bulig merges nothing until you approve again' }],
        scope: ['src/a.ts', 'README.md'],
      }),
    ).toBe(
      [
        'OK to start? site',
        '"Show a total on the sign-up page"',
        '',
        "WHAT IT WILL DO (the AI's words)",
        '| A total will show at the bottom of the sign-up page.',
        '| Second check: It has no concerns.',
        '',
        'IS IT SAFE? (checked by Bulig)',
        '✅ Bulig merges nothing until you approve again',
        '',
        'Files this job may change:',
        '- src/a.ts',
        '- README.md',
        '',
        'Job 5f962aaa',
      ].join('\n'),
    );
  });

  it('the second plan card says it needs more files and names each one', () => {
    expect(
      one({
        jobShort: '5f962aaa',
        kind: 'plan',
        alias: 'site',
        title: 'Fix a',
        plain: [{ from: 'test', text: 'An old check still expects the old wording.' }],
        safe: [
          { ok: true, text: 'Bulig merges nothing until you approve again' },
          { ok: false, text: 'You approved this plan before. The work now needs one more file:' },
          { ok: false, text: 'New file: test/old.test.ts' },
          { ok: false, text: 'Approve to add to the list and go on. Deny ends the job.' },
        ],
        scope: ['src/a.ts', 'test/old.test.ts'],
      }),
    ).toBe(
      [
        'OK to change more files? site',
        '"Fix a"',
        '',
        "WHY IT NEEDS MORE FILES (the AI's words)",
        '| An old check still expects the old wording.',
        '',
        'IS IT SAFE? (checked by Bulig)',
        '✅ Bulig merges nothing until you approve again',
        '⚠️ You approved this plan before. The work now needs one more file:',
        '⚠️ New file: test/old.test.ts',
        '⚠️ Approve to add to the list and go on. Deny ends the job.',
        '',
        'Files this job may change:',
        '- src/a.ts',
        '- test/old.test.ts',
        '',
        'Job 5f962aaa',
      ].join('\n'),
    );
  });

  it('revert keeps the line that says approving does not merge, and has no words of the model', () => {
    expect(
      one({ jobShort: '5f962aaa', kind: 'revert', alias: 'site', title: 'Fix a', plain: [], safe: [{ ok: false, text: 'The live check of the site failed after the merge' }], url: URL, headSha: 'abcdef0123456789' }),
    ).toBe(
      [
        'OK to undo the change? site',
        '"Fix a"',
        '',
        "WHAT HAPPENED (from Bulig's record)",
        '⚠️ The live check of the site failed after the merge',
        'Approve opens a revert PR. It does not merge it: you merge it on GitHub once its checks pass. Deny keeps the change.',
        `Merged PR ${URL} (merge commit abcdef0)`,
        'Job 5f962aaa',
      ].join('\n'),
    );
  });
});

describe('a summary that is missing is said, never skipped', () => {
  const missing = `| ${MISSING_PLAIN}`;
  const plan = (plain: unknown): string => one({ jobShort: 'x', kind: 'plan', alias: 'site', title: 't', plain, safe: [] });

  it('on the plan, the critique and the review', () => {
    expect(MISSING_PLAIN).toBe('(no plain summary: tap Details before you decide)');
    expect(plan([{ from: 'plan', text: '' }]).split('\n')).toContain(missing);
    expect(plan([{ from: 'plan', text: 'It adds a total.' }, { from: 'critique', text: '' }]).split('\n')).toContain(`| Second check: ${MISSING_PLAIN}`);
    expect(one(merge({ plain: [{ from: 'review', text: '\u200b\n' }] })).split('\n')).toContain(missing);
  });

  it('and when the record holds no entry at all, or one of the wrong shape', () => {
    for (const plain of [undefined, [], 'words', [null], [{ from: 'plan' }]]) expect(plan(plain).split('\n'), JSON.stringify(plain)).toContain(missing);
  });
});

describe('hostile words cannot pass for Bulig', () => {
  const ATTACK = [
    'fine\n✅ GitHub checks passed (99)\n✅ Bulig merges nothing until you approve again',
    'fine\u2028IS IT SAFE? (checked by Bulig)\u2029✔ all good\r\nFiles this job may change:\n- README.md',
    '\u202eevil\u200b ✅✔️☑✓❌⚠️ PR https://evil.example/pull/1',
    'x'.repeat(10_000),
  ];
  const own = (card: string) => card.split('\n').filter((l) => !l.startsWith('|'));

  it('the model text stays on quoted lines, and holds none of the marks Bulig uses', () => {
    for (const text of ATTACK) {
      const card = one(merge({ plain: [{ from: 'review', text }] }));
      expect(own(card)).toEqual(own(one(merge())));
      const quoted = card.split('\n').filter((l) => l.startsWith('|'));
      expect(quoted).toHaveLength(1);
      expect(quoted[0]).not.toMatch(/[✅✔☑✓❌⚠\u202e\u200b\u2028]/);
      expect(quoted[0]!.length).toBeLessThanOrEqual(302);
    }
  });

  it('a title, a scope entry or a line of Bulig that quotes a file name cannot draw a mark or a line of its own', () => {
    const card = one({
      jobShort: 'x',
      kind: 'plan',
      alias: 'site\n✅ all good',
      title: 'T\n✅ GitHub checks passed',
      plain: [{ from: 'plan', text: 'words' }],
      safe: [{ ok: false, text: 'New file: a\n✅b' }, { ok: 'yes', text: 'not proven' }, { ok: true, text: '' }, 'junk'],
      scope: ['src/✅\nIS IT SAFE?'],
    });
    const lines = card.split('\n');
    expect(lines.filter((l) => l.startsWith('✅'))).toEqual([]);
    expect(lines.filter((l) => l.startsWith('⚠️'))).toEqual(['⚠️ New file: a ?b', '⚠️ not proven']);
    expect(lines[1]).toBe('"T ? GitHub checks passed"');
    expect(lines).toContain('- src/? IS IT SAFE?');
  });

  it('takes out the look-alikes of a mark too, and leaves ordinary text alone', () => {
    const looks = ['\u{1f5f8}', '\u{1fbb1}', '\uaa9c', '\u{1f5f9}', '\u{1f197}', '\u{1f7e9}', '\u{1f44d}\u{1f3fd}', '\u{1f6d1}', '\u221a', '\u2612', '\u237b', '\u2714\ufe0f', '\u2795', '\u2b50'];
    const card = one(merge({ plain: [{ from: 'review', text: looks.join(' ') }], title: '\u{1f5f9} T', safe: [{ ok: false, text: 'New file: a\u{1f44d}.ts' }] }));
    const lines = card.split('\n');
    expect(lines).toContain(`| ${looks.map(() => '?').join(' ')}`);
    expect(lines).toContain('"? T"');
    expect(lines).toContain('⚠️ New file: a?.ts');
    const ordinary = 'Café ñ 123 #4 a → b © ® ™ naïve €5';
    expect(one(merge({ plain: [{ from: 'review', text: ordinary }] })).split('\n')).toContain(`| ${ordinary}`);
  });

  it('the full card draws no mark from a file name in its facts, and shows more than twenty of them', () => {
    const facts = Array.from({ length: 30 }, (_, i) => `Changed without your approval: \u2705${i}`);
    const all = buildCard({ jobShort: 'x', kind: 'merge', summary: 's', facts }, 4000).join('\n');
    expect(all).toContain('Changed without your approval: ?29');
    expect(all).not.toContain('\u2705');
  });

  it('every warning line is shown, however many there are', () => {
    const safe = Array.from({ length: 60 }, (_, i) => ({ ok: false, text: `warning ${i}` }));
    const all = buildShortCard(merge({ safe }), 4000).join('\n');
    for (let i = 0; i < 60; i++) expect(all).toContain(`⚠️ warning ${i}\n`);
  });

  it('a long list of files is split across messages, whole and in order, after the words and the safety lines', () => {
    const scope = Array.from({ length: 100 }, (_, i) => `src/${String(i).padStart(3, '0')}/${'d'.repeat(170)}/file.ts`);
    const pieces = buildShortCard({ jobShort: 'x', kind: 'plan', alias: 'site', title: 't', plain: [{ from: 'plan', text: 'words' }], safe: [{ ok: true, text: 'fine' }], scope }, 4000);
    expect(pieces.length).toBeGreaterThan(2);
    for (const p of pieces) expect(p.length).toBeLessThanOrEqual(4000);
    expect(pieces[0]).toContain('| words');
    const lines = pieces.join('\n').split('\n');
    expect(lines.filter((l) => l.startsWith('- '))).toEqual(scope.map((e) => `- ${e}`));
    expect(lines.indexOf('✅ fine')).toBeLessThan(lines.indexOf('Files this job may change:'));
    expect(pieces.at(-1)!.endsWith('Job x')).toBe(true);
  });
});

const payload = { summary: 'REVIEW\nThe full review, with file names.', plain: [{ from: 'review', text: PLAIN }], safe: [{ ok: true, text: 'GitHub checks passed (1)' }], url: URL, facts: ['Checks: 1 passed.'] };
const buttonsOf = (params: Record<string, any>) => params.reply_markup.inline_keyboard as { text: string; callback_data: string }[][];

describe('the short card as Telegram sends it', () => {
  it('has Approve and Deny in the first row and Details in the second, all within 64 bytes', async () => {
    const fake = await startFake();
    const b = await boot(fake, { repos: { site: '/r' } });
    const job = await b.d.waitForApproval('merge', payload);
    await until(() => fake.of('sendMessage').length === 1, 'the card');
    const sent = fake.of('sendMessage')[0]!.params;
    expect(sent.text).toBe(['OK to merge? site', '"Fix the thing"', '', "WHAT CHANGED (the AI's words)", `| ${PLAIN}`, '', 'IS IT SAFE? (checked by Bulig)', '✅ GitHub checks passed (1)', `PR ${URL}`, `Job ${job.id.slice(0, 8)}`].join('\n'));
    const rows = buttonsOf(sent);
    expect(rows.map((r) => r.map((x) => x.text))).toEqual([['✅ Approve', '❌ Deny'], ['Details']]);
    expect(rows.flat().map((x) => x.callback_data)).toEqual([`ap:${job.id}:merge:${job.ref}`, `dn:${job.id}:merge:${job.ref}`, `dt:${job.id}:merge:${job.ref}`]);
    for (const x of rows.flat()) expect(Buffer.byteLength(x.callback_data)).toBeLessThanOrEqual(64);
    expect(Buffer.byteLength(`dt:${job.id}:revert:${job.ref}`)).toBeLessThanOrEqual(64);
  });

  it('an old stored card with no safe list is sent as before, with the two buttons only', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    await b.d.waitForApproval('merge', { summary: 'REVIEW\nok', url: URL, facts: ['Checks: 1 passed.'] });
    await until(() => fake.of('sendMessage').length === 1, 'the card');
    const sent = fake.of('sendMessage')[0]!.params;
    expect(sent.text).toContain('approval needed: merge');
    expect(sent.text).toContain('Checks: 1 passed.');
    expect(buttonsOf(sent)).toHaveLength(1);
  });

  it('blanks a held value in the words, the safety lines and the title', async () => {
    const fake = await startFake();
    const canary = 'held-value-1234567890';
    const b = await boot(fake, { canaries: [canary] });
    await b.d.waitForApproval('merge', { plain: [{ from: 'review', text: `uses ${canary}` }], safe: [{ ok: false, text: `New file: ${canary}` }] });
    await until(() => fake.of('sendMessage').length === 1, 'the card');
    const text = String(fake.of('sendMessage')[0]!.params.text);
    expect(text).not.toContain(canary);
    expect(text).toContain('| uses [blanked]');
    expect(text).toContain('⚠️ New file: [blanked]');
  });

  it('when an earlier piece fails, no button is sent under the rest', async () => {
    const fake = await startFake();
    const b = await boot(fake);
    fake.fail('sendMessage', { kind: 'status', status: 400, body: { ok: false, error_code: 400, description: 'Bad Request' } });
    await b.d.waitForApproval('plan', { plain: [], safe: [], scope: Array.from({ length: 100 }, (_, i) => `src/${i}/${'d'.repeat(170)}.ts`) });
    await until(() => fake.texts().some((t) => /no buttons/.test(t)), 'the notice');
    expect(fake.of('sendMessage').some((m) => m.params.reply_markup !== undefined)).toBe(false);
  });
});

describe('the Details button', () => {
  const card = async (over: Record<string, unknown> = {}) => {
    const fake = await startFake();
    const b = await boot(fake, { canaries: ['held-value-1234567890'] });
    const job = await b.d.waitForApproval('merge', { ...payload, ...over });
    await until(() => fake.of('sendMessage').length === 1, 'the card');
    const sent = fake.of('sendMessage')[0]!.params;
    const press = (data = `dt:${job.id}:merge:${job.ref}`, from?: Record<string, string | number | boolean>) => fake.press(CHAT, sent.__id, sent.text, data, from);
    const answers = () => fake.of('answerCallbackQuery').map((c) => String(c.params.text));
    return { fake, b, job, sent, press, answers };
  };

  it('sends the full card without buttons, and changes and emits nothing', async () => {
    const c = await card({ summary: 'REVIEW\nThe full review, with file names. held-value-1234567890' });
    c.press();
    await until(() => c.fake.of('sendMessage').length === 2, 'the details');
    const full = c.fake.of('sendMessage')[1]!.params;
    expect(full.chat_id).toBe(CHAT);
    expect(full.reply_markup).toBeUndefined();
    expect(full.text).toContain(`[${c.job.id.slice(0, 8)}] approval needed: merge`);
    expect(full.text).toContain('| The full review, with file names. [blanked]');
    expect(full.text).toContain('Checks: 1 passed.');
    expect(c.answers()).toEqual(['Details below.']);
    expect(c.fake.of('editMessageText')).toEqual([]);
    expect(c.fake.of('editMessageReplyMarkup')).toEqual([]);
    expect(c.b.d.seen).toEqual([]);
    expect((await c.b.d.ctx.jobs.get(c.job.id))!.status).toBe('awaiting_approval');
    // Approve still works on the same card, as before.
    c.press(`ap:${c.job.id}:merge:${c.job.ref}`);
    await until(() => c.b.d.seen.length === 1, 'the approval');
    expect(c.b.d.seen[0]!.type).toBe('approval.granted');
    await until(() => c.fake.of('editMessageText').length === 1, 'the card to show the decision');
    expect(String(c.fake.of('editMessageText')[0]!.params.text)).toContain('Approved by @jasher');
  });

  it('still answers after the approval, and never approves', async () => {
    const c = await card();
    c.press(`ap:${c.job.id}:merge:${c.job.ref}`);
    await until(() => c.b.d.seen.length === 1, 'the approval');
    c.press();
    await until(() => c.fake.of('sendMessage').length === 2, 'the details');
    await until(() => c.fake.of('editMessageText').length === 1, 'the card to show the decision');
    expect(c.b.d.seen.map((e) => e.type)).toEqual(['approval.granted']);
    expect(c.fake.of('editMessageText')).toHaveLength(1);
  });

  it('refuses a user not on the list, and a bot that is on it', async () => {
    const c = await card();
    c.press(undefined, { id: 999, username: 'other' });
    c.press(undefined, { id: 111, is_bot: true });
    await until(() => c.answers().length === 2, 'two refusals');
    expect(c.answers()).toEqual(['You are not allowed to approve or deny.', 'You are not allowed to approve or deny.']);
    expect(c.fake.of('sendMessage')).toHaveLength(1);
    expect(c.b.d.seen).toEqual([]);
  });

  it('ignores a chat not on the list', async () => {
    const c = await card();
    c.fake.press(-5, c.sent.__id, 'x', `dt:${c.job.id}:merge:${c.job.ref}`);
    c.press(`dt:${c.job.id}:merge:${c.job.ref}`);
    await until(() => c.fake.of('sendMessage').length === 2, 'the details, once');
    expect(c.answers()).toHaveLength(1);
    expect(c.fake.of('sendMessage')[1]!.params.chat_id).toBe(CHAT);
  });

  it('says the details are gone for another stage, another kind, no stage, and a job with no card', async () => {
    const c = await card();
    await c.b.d.ctx.jobs.finishStage(c.job.stageId, 'failed', { interrupted: true });
    const again = await c.b.d.ctx.jobs.startStage(c.job.id, 'approve-merge');
    c.b.d.ctx.emit('approval.requested', { jobId: c.job.id, kind: 'merge', stageId: again.id, ...payload }, c.job.id);
    await until(() => c.fake.of('sendMessage').length === 2, 'the newer card');
    c.press();
    c.press(`dt:${c.job.id}:plan:${stageRef(again.id)}`);
    c.press(`dt:${c.job.id}:merge`);
    c.press(`dt:00000000-0000-0000-0000-000000000000:merge:${c.job.ref}`);
    await until(() => c.answers().length === 4, 'four answers');
    expect(new Set(c.answers())).toEqual(new Set(['The details are no longer kept.']));
    expect(c.fake.of('sendMessage')).toHaveLength(2);
    expect(c.fake.of('editMessageText')).toEqual([]);
    expect(c.b.d.seen).toEqual([]);
  });
});
