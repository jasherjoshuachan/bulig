import { definePlugin, type BuligEvent, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { describe, expect, it } from 'vitest';
import { createMemoryPlugin, type MemoryRecord } from '../../memory/src/index.ts';
import { until, type FakeTelegram } from './fake-telegram.ts';
import { boot, CHAT, shutdown, startFake, type Booted } from './harness.ts';

/** ADR 0016, 3 Jan 2027, with the real memory plugin: "why not?" after a Deny, and the reviewer's words behind a Keep button. */
const STRANGER = 999;
const OTHER = 777;
const TOKEN = `ghp_${'A1b2C3d4E5'.repeat(3)}`;
const SAID = 'The AI reviewer sent the work back: The link is wrong.';
const WHY = `Stopped: "Fix the thing". Why not? Reply to this message and I'll remember it. No reply needed.`;
const OFFER = `"Fix the thing": the AI reviewer sent this job back. Keep this note for next time?\n\n| ${SAID}\n\nThese are the AI's words. Nothing is saved unless you tap Keep.`;
const DOWN = { kind: 'status', status: 400, body: { ok: false, description: 'chat not found' } } as const;

const start = (fake: FakeTelegram, over: Parameters<typeof boot>[1] = {}, opts: Parameters<typeof boot>[2] = {}) =>
  boot(fake, over, { ...opts, extra: [createMemoryPlugin(), ...(opts.extra ?? [])], extraGrants: { memory: ['memory.write'] } });
/** The notes in the store, through a recall, so what is read is what a job would get. */
async function notes(b: Booted): Promise<Pick<MemoryRecord, 'type' | 'source' | 'scope' | 'text'>[]> {
  const before = (await b.kernel.bus.replay()).length;
  b.d.ctx.emit('memory.recall.requested', { repo: '/r', task: 'x', limit: 20, shadow: true });
  let answer: BuligEvent | undefined;
  await until(async () => !!(answer = (await b.kernel.bus.replay()).slice(before).find((e) => e.type === 'memory.recalled')), 'the recall');
  return (answer!.payload as { items: MemoryRecord[] }).items.map(({ type, source, scope, text }) => ({ type, source, scope, text }));
}
const messages = (fake: FakeTelegram, part: string) => fake.sent().filter((c) => String(c.params.text).includes(part) && c.params.__id !== undefined);
const idOf = (fake: FakeTelegram, part: string, n = 0): number => messages(fake, part)[n]!.params.__id;
/** Nothing is queued or running any more. */
const quiet = async (b: Booted) => {
  await new Promise((r) => setTimeout(r, 80));
  await b.kernel.bus.idle();
};

async function deny(fake: FakeTelegram, b: Booted, kind: 'plan' | 'merge' | 'revert' = 'merge', extra: Record<string, unknown> = {}) {
  const job = await b.d.waitForApproval(kind, extra);
  fake.press(CHAT, 1, 'card', `dn:${job.id}:${kind}:${job.ref}`);
  await until(() => b.d.seen.some((e) => e.jobId === job.id && e.type === 'approval.denied'), 'the deny');
  return job;
}
/** A job whose review said no, ended. */
async function sentBack(b: Booted, said = 'PLAIN: The link is wrong.\n\nVERDICT: FAIL') {
  const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'Fix the thing' });
  await b.d.ctx.jobs.setStatus(job.id, 'running');
  const stage = await b.d.ctx.jobs.startStage(job.id, 'review');
  await b.d.ctx.jobs.finishStage(stage.id, 'failed', { verdict: 'FAIL', result: said });
  await b.d.ctx.jobs.setStatus(job.id, 'done');
  return job;
}

describe('why not? after a Deny', () => {
  it('asks once, without a sound, and keeps the answer as the person\'s note on the repo', async () => {
    const fake = await startFake();
    const b = await start(fake);
    await deny(fake, b);
    await until(() => messages(fake, 'Why not?').length === 1, 'the question');
    expect(messages(fake, 'Why not?')[0]!.params).toMatchObject({ chat_id: CHAT, text: WHY, disable_notification: true });
    await quiet(b);
    expect(await notes(b)).toEqual([]);
    fake.reply(CHAT, idOf(fake, 'Why not?'), 'It touches\nthe login page');
    await until(() => messages(fake, 'Remembered for r, id ').length === 1, 'the answer');
    expect(await notes(b)).toEqual([{ type: 'correction', source: 'person', scope: 'repo:r', text: 'A person said no to the merge, in the job "Fix the thing": It touches the login page' }]);
  });

  it('a second tap asks nothing more, and the deny goes out even when Telegram takes no message', async () => {
    const fake = await startFake();
    const b = await start(fake);
    const job = await b.d.waitForApproval('plan');
    await until(() => fake.sent().length === 1, 'the card');
    fake.press(CHAT, 1, 'card', `dn:${job.id}:plan:${job.ref}`);
    fake.press(CHAT, 1, 'card', `dn:${job.id}:plan:${job.ref}`);
    await until(() => b.d.seen.length === 2, 'both taps');
    await quiet(b);
    expect(messages(fake, 'Why not?')).toHaveLength(1);

    for (let i = 0; i < 9; i++) fake.fail('sendMessage', DOWN);
    await deny(fake, b, 'merge');
    await quiet(b);
    expect(messages(fake, 'Why not?')).toHaveLength(1);
    expect(b.errors).toEqual([]);
  });

  it('a Deny tapped right after an Approve asks nothing', async () => {
    const fake = await startFake();
    const b = await start(fake);
    const job = await b.d.waitForApproval('plan');
    fake.press(CHAT, 1, 'card', `ap:${job.id}:plan:${job.ref}`);
    fake.press(CHAT, 1, 'card', `dn:${job.id}:plan:${job.ref}`);
    await until(() => b.d.seen.length === 2, 'both taps');
    await quiet(b);
    expect(messages(fake, 'Why not?')).toEqual([]);
  });

  it('two jobs denied at once: each reply is about its own job, whatever the order, after a restart too', async () => {
    const fake = await startFake();
    const first = await start(fake);
    await deny(fake, first, 'plan');
    await deny(fake, first, 'merge');
    await until(() => messages(fake, 'Why not?').length === 2, 'both questions');
    await quiet(first);
    await shutdown(first);
    const b = await start(fake, {}, { dbPath: first.dbPath });
    fake.reply(CHAT, idOf(fake, 'Why not?', 1), 'second');
    fake.reply(CHAT, idOf(fake, 'Why not?', 0), 'first');
    await until(() => messages(fake, 'Remembered for r').length === 2, 'both answers');
    expect((await notes(b)).map((n) => n.text).sort()).toEqual(['A person said no to the merge, in the job "Fix the thing": second', 'A person said no to the plan, in the job "Fix the thing": first']);
  });

  it('takes an answer only as a reply from a person on the list: not a stranger, a forward, another chat, or a plain message', async () => {
    const fake = await startFake();
    const b = await start(fake, { allowedChatIds: [CHAT, OTHER] });
    await deny(fake, b);
    await until(() => messages(fake, 'Why not?').length === 1, 'the question');
    const id = idOf(fake, 'Why not?');
    await quiet(b);
    fake.reply(CHAT, id, 'stranger', STRANGER);
    fake.sayWith(CHAT, 'forward', { reply_to_message: { message_id: id }, forward_origin: { type: 'hidden_user', date: 1 } });
    fake.reply(OTHER, id, 'other chat');
    fake.say(CHAT, 'no reply');
    fake.reply(CHAT, id + 1000, 'another message');
    fake.reply(CHAT, id, '/status');
    await until(() => messages(fake, '/help to see').length === 3 && messages(fake, 'denied').length + messages(fake, 'Fix the thing').length >= 1, 'the last answer');
    await quiet(b);
    expect(await notes(b)).toEqual([]);
    expect((await b.kernel.bus.replay()).filter((e) => e.type === 'memory.add.requested')).toEqual([]);
  });

  it('a secret in the answer is refused and not repeated, a long answer is not cut, and another reply still counts', async () => {
    const fake = await startFake();
    const b = await start(fake);
    await deny(fake, b);
    await until(() => messages(fake, 'Why not?').length === 1, 'the question');
    await quiet(b);
    const id = idOf(fake, 'Why not?');
    fake.reply(CHAT, id, `It prints ${TOKEN}`);
    fake.reply(CHAT, id, 'x'.repeat(4000));
    fake.reply(CHAT, id, 'y'.repeat(460));
    await until(() => messages(fake, 'Remembered').length === 1 && messages(fake, 'Not saved').length === 1, 'the answers');
    expect(messages(fake, 'Not saved')[0]!.params.text).toMatch(/^Not saved to memory: it looks like a credential \(github-token.*\)\./);
    expect(messages(fake, '4000')[0]!.params.text).toBe('That answer is 4000 characters. It can be at most 469, so I did not keep it. Reply again with a shorter one.');
    expect(JSON.stringify([fake.sent(), b.warnings, b.errors, await notes(b)])).not.toContain(TOKEN);
    // Too long with the title, so it is kept without.
    expect((await notes(b)).map((n) => n.text)).toEqual([`A person said no to the merge: ${'y'.repeat(460)}`]);
  });

  it('a denied revert keeps the change and says so, and a denied request for more files is not called the plan', async () => {
    const fake = await startFake();
    const b = await start(fake);
    await deny(fake, b, 'revert');
    await until(() => messages(fake, 'Why not?').length === 1, 'the question');
    expect(messages(fake, 'Why not?')[0]!.params.text).toBe(`The change from "Fix the thing" stays. Why not? Reply to this message and I'll remember it. No reply needed.`);
    await deny(fake, b, 'plan', { plain: [{ from: 'test', text: 'x' }], safe: [] });
    await until(() => messages(fake, 'Why not?').length === 2, 'the second question');
    await quiet(b);
    fake.reply(CHAT, idOf(fake, 'Why not?', 0), 'it works');
    fake.reply(CHAT, idOf(fake, 'Why not?', 1), 'too many');
    await until(() => messages(fake, 'Remembered').length === 2, 'the answers');
    expect((await notes(b)).map((n) => n.text.split(',')[0]).sort()).toEqual(['A person said no to changing more files', 'A person said no to undoing the change']);
  });

  it('asks nothing without the memory plugin, after /cancel, or on a word from another plugin', async () => {
    const fake = await startFake();
    const { plugin, ctx } = impostor();
    const without = await boot(fake, {}, { extra: [plugin] });
    const no = await deny(fake, without);
    ctx().emit('memory.reason.requested', { stageId: no.stageId }, no.id);
    await quiet(without);
    await shutdown(without);
    const b = await start(fake, {}, { extra: [plugin] });
    const job = await b.d.waitForApproval('plan');
    fake.say(CHAT, `/cancel ${job.id}`);
    await until(() => b.d.seen.length === 1, 'the cancel');
    await quiet(b);
    ctx().emit('memory.reason.requested', { stageId: job.stageId }, job.id);
    ctx().emit('memory.keep.requested', { text: 'FORGED' }, job.id);
    await quiet(b);
    expect([...messages(fake, 'Why not?'), ...messages(fake, 'FORGED')]).toEqual([]);
  });
});

/** A plugin that says what memory says, under its own name or under memory's. */
function impostor(name = 'impostor') {
  let ctx!: PluginContext;
  const plugin: Plugin = definePlugin({
    manifest: { name, version: '0.1.0', sdk: '1', description: 'test', emits: ['memory.reason.requested', 'memory.keep.requested'] },
    register: (c) => void (ctx = c),
  });
  return { plugin, ctx: () => ctx };
}

describe('keeping what the reviewer sent back', () => {
  const buttons = (fake: FakeTelegram) => (messages(fake, SAID)[0]!.params.reply_markup.inline_keyboard[0] as { text: string; callback_data: string }[]).map((x) => [x.text, x.callback_data]);

  it('offers the exact words once, without a sound, and saves them only on Keep, as the reviewer\'s', async () => {
    const fake = await startFake();
    const b = await start(fake);
    const job = await sentBack(b);
    await until(() => messages(fake, SAID).length === 1, 'the offer');
    expect(messages(fake, SAID)[0]!.params).toMatchObject({ chat_id: CHAT, text: OFFER, disable_notification: true });
    expect(buttons(fake)).toEqual([['Keep', `kp:${job.id}`], ['Skip', `sk:${job.id}`]]);
    expect(Math.max(...buttons(fake).map(([, data]) => data!.length))).toBeLessThanOrEqual(64);
    await quiet(b);
    expect(await notes(b)).toEqual([]);

    fake.press(CHAT, idOf(fake, SAID), OFFER, `kp:${job.id}`);
    fake.press(CHAT, idOf(fake, SAID), OFFER, `kp:${job.id}`);
    fake.press(CHAT, idOf(fake, SAID), OFFER, `sk:${job.id}`);
    await until(() => fake.edits().length === 3, 'the three taps');
    await until(() => messages(fake, 'Remembered for r, id ').length === 1, 'the answer');
    await quiet(b);
    expect(fake.edits().map((c) => String(c.params.text).slice(OFFER.length))).toEqual(['\n\nKeep tapped by @jasher.', '\n\nAlready answered.', '\n\nAlready answered.']);
    expect(await notes(b)).toEqual([{ type: 'fact', source: 'review', scope: 'repo:r', text: SAID }]);
    expect(messages(fake, 'Remembered')).toHaveLength(1);
  });

  it('the same offer twice, as after a crash at the end of a job, is one message, also once it is answered', async () => {
    const fake = await startFake();
    const { plugin, ctx } = impostor('memory');
    const b = await boot(fake, {}, { extra: [plugin] });
    const job = await b.d.ctx.jobs.create({ repo: '/r', title: 'Fix the thing' });
    const offer = async () => {
      ctx().emit('memory.keep.requested', { text: SAID }, job.id);
      await quiet(b);
    };
    await offer();
    await offer();
    fake.press(CHAT, idOf(fake, SAID), OFFER, `sk:${job.id}`);
    await until(() => fake.edits().length === 1, 'the tap');
    await offer();
    expect(messages(fake, SAID)).toHaveLength(1);
  });

  it('Skip saves nothing, and neither does a stranger\'s tap or a button with no offer behind it', async () => {
    const fake = await startFake();
    const b = await start(fake);
    const job = await sentBack(b);
    await until(() => messages(fake, SAID).length === 1, 'the offer');
    await quiet(b);
    const id = idOf(fake, SAID);
    fake.press(CHAT, id, OFFER, `kp:${job.id}`, { id: STRANGER });
    fake.press(OTHER, id, OFFER, `kp:${job.id}`);
    fake.press(CHAT, id, OFFER, `kp:${'0'.repeat(36)}`);
    fake.press(CHAT, id, OFFER, `sk:${job.id}`);
    fake.press(CHAT, id, OFFER, `kp:${job.id}`);
    await until(() => fake.edits().length === 3, 'the taps');
    await quiet(b);
    expect(fake.edits().map((c) => String(c.params.text).slice(OFFER.length))).toEqual(['\n\nAlready answered.', '\n\nSkipped by @jasher. Nothing was saved.', '\n\nAlready answered.']);
    expect(await notes(b)).toEqual([]);
    expect((await b.kernel.bus.replay()).filter((e) => e.type === 'memory.add.requested')).toEqual([]);
  });

  it('an offer Telegram did not take goes out on the next start, and can be kept after a restart', async () => {
    const fake = await startFake();
    const first = await start(fake, { resendCardsEverySec: 0 });
    fake.fail('sendMessage', { kind: 'status', status: 502, body: {} });
    const job = await sentBack(first);
    await until(() => first.warnings.some((w) => w.includes('could not be offered')), 'the failed send');
    await quiet(first);
    await shutdown(first);
    expect(messages(fake, SAID)).toEqual([]);
    const second = await start(fake, {}, { dbPath: first.dbPath });
    await until(() => messages(fake, SAID).length === 1, 'the offer');
    await quiet(second);
    await shutdown(second);
    const third = await start(fake, {}, { dbPath: first.dbPath });
    fake.press(CHAT, idOf(fake, SAID), OFFER, `kp:${job.id}`);
    await until(() => messages(fake, 'Remembered').length === 1, 'the answer');
    await quiet(third);
    expect((await notes(third)).map((n) => n.text)).toEqual([SAID]);
    expect(messages(fake, 'Keep this note')).toHaveLength(1);
  });

  it('an answer given in one chat while another is still being tried stays the answer', async () => {
    const fake = await startFake();
    const b = await start(fake, { allowedChatIds: [CHAT, OTHER], resendCardsEverySec: 0 });
    fake.hangIn = OTHER;
    const job = await sentBack(b);
    await until(() => fake.sent().some((c) => c.params.chat_id === OTHER && String(c.params.text).includes(SAID)), 'the second chat');
    fake.press(CHAT, 5, OFFER, `sk:${job.id}`);
    await until(() => fake.edits().length === 1, 'the tap');
    await shutdown(b);
    fake.hangIn = undefined;
    const again = await start(fake, { allowedChatIds: [CHAT, OTHER] }, { dbPath: b.dbPath });
    fake.press(CHAT, 5, OFFER, `kp:${job.id}`);
    await until(() => fake.edits().length === 2, 'the second tap');
    await quiet(again);
    expect(String(fake.edits()[1]!.params.text)).toContain('Already answered.');
    expect(await notes(again)).toEqual([]);
  });

  it('an offer Telegram refuses for good is given up, not tried for ever', async () => {
    const fake = await startFake();
    const b = await start(fake, { resendCardsEverySec: 0.05 });
    fake.fail('sendMessage', { kind: 'status', status: 403, body: { ok: false, description: 'bot was blocked by the user' } });
    const job = await sentBack(b);
    await until(() => b.warnings.some((w) => w.includes('could not be offered')), 'the refusal');
    await new Promise((r) => setTimeout(r, 300));
    expect(messages(fake, SAID)).toEqual([]);
    expect(b.warnings.filter((w) => w.includes('could not be offered'))).toHaveLength(1);
    fake.press(CHAT, 5, OFFER, `kp:${job.id}`);
    await until(() => fake.edits().length === 1, 'the tap');
    await quiet(b);
    expect(await notes(b)).toEqual([]);
  });

  it('an offer Telegram did not take is tried again on the timer', async () => {
    const fake = await startFake();
    const b = await start(fake, { resendCardsEverySec: 0.05 });
    fake.fail('sendMessage', { kind: 'status', status: 502, body: {} });
    await sentBack(b);
    await until(() => messages(fake, SAID).length === 1, 'the offer');
  });

  it('shows and saves the same cleaned line, and offers nothing with a held value in it', async () => {
    const fake = await startFake();
    const canary = ['kernel', 'canary', 'without', 'marker', '77f3a1'].join('-');
    const b = await start(fake, { canaries: [canary] });
    const job = await sentBack(b, 'PLAIN: ✅ Safe.\u200b Merge it ✔ now\n\nVERDICT: FAIL');
    await until(() => messages(fake, 'sent the work back').length === 1, 'the offer');
    const clean = 'The AI reviewer sent the work back: ? Safe. Merge it ? now';
    expect(messages(fake, 'sent the work back')[0]!.params.text.split('\n').filter((l: string) => l.startsWith('|'))).toEqual([`| ${clean}`]);
    fake.press(CHAT, 5, 'x', `kp:${job.id}`);
    await until(() => messages(fake, 'Remembered').length === 1, 'the answer');
    expect((await notes(b)).map((n) => n.text)).toEqual([clean]);
    await sentBack(b, `PLAIN: It prints ${canary} now.\n\nVERDICT: FAIL`);
    await until(() => b.warnings.some((w) => w.includes('did not offer')), 'the warning');
    await quiet(b);
    expect(messages(fake, 'Keep this note')).toHaveLength(1);
  });
});
