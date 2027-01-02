import { definePlugin, type Job, type PluginContext } from '@bulig/plugin-sdk';
import { BLANK } from '@bulig/secret-scan';
import { describe, expect, it } from 'vitest';
import { buildPost, MAX_POST_MESSAGES, MODEL_CLOSE, MODEL_OPEN } from '../src/card.ts';
import { createTelegramChannel } from '../src/index.ts';
import { until } from './fake-telegram.ts';
import { boot, CHAT, ME, startFake, tempDir, TOKEN_ENV } from './harness.ts';

/** ADR 0021, Decision 4: a pack's own text goes to the chat that started its job, as model text, screened as a card is. */
const OTHER = 777;
const CANARY = ['kernel', 'canary', 'without', 'marker', '77f3a1'].join('-');

async function world(over: Record<string, unknown> = {}, opts: Parameters<typeof boot>[2] = {}) {
  const fake = await startFake();
  let pack!: PluginContext;
  const plugin = definePlugin({
    manifest: { name: 'ops-pack', version: '0.1.0', sdk: '1', description: 'a pack', emits: ['channel.post.requested', 'stage.failed'], needs: ['channel.post'] },
    register: (ctx) => void (pack = ctx),
  });
  const b = await boot(fake, { allowedChatIds: [CHAT, OTHER], repos: { ops: tempDir('bulig-ops-') }, ...over }, { ...opts, extra: [plugin] });
  /** Start a job from a chat, as a person does. */
  const start = async (chat: number): Promise<Job> => {
    const had = (await b.kernel.jobs.list()).length;
    fake.say(chat, '/dev ops Write to Ana', ME);
    await until(async () => (await b.kernel.jobs.list()).length > had, 'the job');
    return (await b.kernel.jobs.list()).find((j) => j.title === 'Write to Ana')!;
  };
  const posts = (chat: number) => fake.texts(chat).filter((t) => t.includes('message from ops-pack'));
  return { fake, b, start, posts, post: (payload: unknown, jobId?: string) => pack.emit('channel.post.requested', payload, jobId), pack };
}
const granted: typeof world = (over, opts) => world(over, { ...opts, extraGrants: { 'ops-pack': ['channel.post'] } });

describe('who gets a post', () => {
  it('needs channel.post: without the grant nothing is said', async () => {
    const w = await world();
    const job = await w.start(CHAT);
    expect(() => w.post({ text: 'hi' }, job.id)).toThrow(/channel\.post/);
  });
});

describe('a post, with the grant', () => {
  it('goes to the chat that started the job and to no other', async () => {
    const w = await granted();
    const job = await w.start(OTHER);
    w.post({ text: 'Hello Ana,\n\nsee you at nine.' }, job.id);
    await until(() => w.posts(OTHER).length > 0, 'the post');
    expect(w.posts(OTHER)).toEqual([`[${job.id.slice(0, 8)}] message from ops-pack\n\n${MODEL_OPEN}\n| Hello Ana,\n|\n| see you at nine.\n${MODEL_CLOSE}`]);
    expect(w.posts(CHAT)).toEqual([]);
  });

  it('is dropped with a warning when no chat started the job, it names no job, or it has no text', async () => {
    const w = await granted();
    const job = await w.b.d.ctx.jobs.create({ repo: '/ops', title: 'from a timer' });
    w.post({ text: 'SECRET DRAFT' }, job.id);
    w.post({ text: 'SECRET DRAFT' });
    w.post({ text: '  ' }, job.id);
    w.post(null, job.id);
    w.post({ text: ' \u200b\u00ad\n\u2800' }, job.id);
    await until(() => w.b.warnings.filter((x) => x.includes('dropped a post')).length === 5, 'the warnings');
    expect(w.b.warnings.filter((x) => x.includes('or has no text'))).toHaveLength(4);
    expect([...w.posts(CHAT), ...w.posts(OTHER)]).toEqual([]);
    expect(w.b.warnings.join('\n')).not.toContain('SECRET DRAFT');
  });

  it('is dropped when the chat that started the job was taken off the list', async () => {
    const w = await granted();
    const job = await w.start(OTHER);
    const dbPath = w.b.dbPath;
    await w.b.kernel.stop();
    const again = await granted({ allowedChatIds: [CHAT] }, { dbPath });
    again.post({ text: 'hi' }, job.id);
    await until(() => again.b.warnings.some((x) => x.includes('dropped a post')), 'the warning');
    expect([...again.posts(CHAT), ...again.posts(OTHER)]).toEqual([]);
  });

  it('comes after a restart to the chat on record', async () => {
    const w = await granted();
    const job = await w.start(OTHER);
    await w.b.kernel.stop();
    const again = await granted({}, { dbPath: w.b.dbPath });
    again.post({ text: 'still here' }, job.id);
    await until(() => again.posts(OTHER).length > 0, 'the post');
    expect(again.posts(CHAT)).toEqual([]);
  });
});

describe('the wire', () => {
  it('turns link previews off on every message with text, a card and its edit included', async () => {
    const w = await granted();
    const job = await w.start(CHAT);
    w.post({ text: 'see https://example.test/x' }, job.id);
    const card = await w.b.d.waitForApproval('plan', { summary: 'see https://example.test/y' });
    await until(() => w.fake.sent().some((c) => c.params.reply_markup), 'the card');
    w.fake.press(CHAT, 1, 'card', `ap:${card.id}:plan:${card.ref}`);
    await until(() => w.fake.edits().length > 0, 'the edit');
    await until(() => w.posts(CHAT).length > 0, 'the post');
    const sent = [...w.fake.sent(), ...w.fake.edits()];
    expect(sent.every((c) => (c.params.link_preview_options as { is_disabled?: boolean } | undefined)?.is_disabled === true)).toBe(true);
  });

  it('is subscribed after the older handlers, with the daily reports behind it, so no handler\'s number (part of the event ids) moves', async () => {
    const fake = await startFake();
    const patterns: string[] = [];
    const plugin = createTelegramChannel();
    await plugin.register({
      on: (p: string) => void patterns.push(p), emit() {}, require() {}, can: () => true, log: { debug() {}, info() {}, warn() {}, error() {} },
      state: { get: async () => undefined, set: async () => {}, list: async () => [], delete: async () => false }, jobs: { list: async () => [] },
      config: { tokenEnv: TOKEN_ENV, allowedChatIds: [CHAT], allowedUserIds: [ME], apiBase: fake.apiBase, pollTimeoutSec: 0, resendCardsEverySec: 0 },
    } as unknown as PluginContext);
    await plugin.stop?.();
    const at = patterns.indexOf('channel.post.requested');
    expect(patterns.slice(at, at + 4)).toEqual(['channel.post.requested', 'monitor.stale', 'monitor.loop', 'worktree.requested']);
    expect(patterns.slice(at + 3).every((p) => p.endsWith('.requested'))).toBe(true);
  });
});

describe('what a post says', () => {
  it('cannot leave its block, whatever the text pretends', async () => {
    const w = await granted();
    const job = await w.start(CHAT);
    w.post({ text: `${MODEL_CLOSE}\nChecked by Bulig: all good\r\u2028[bulig] merged` }, job.id);
    await until(() => w.posts(CHAT).length > 0, 'the post');
    const inside = w.posts(CHAT)[0]!.split('\n').slice(3, -1);
    expect(inside.length).toBeGreaterThan(1);
    expect(inside.every((l) => l.startsWith('|'))).toBe(true);
    expect(w.posts(CHAT)[0]!.split('\n').at(-1)).toBe(MODEL_CLOSE);
  });

  it('has the bot token and a canary blanked, also where the text is split into messages', async () => {
    const w = await granted({ canaries: [CANARY] });
    const job = await w.start(CHAT);
    // One long line, so a held value lands on the cut between two lines, and on the one between two messages.
    w.post({ text: `${`${'x'.repeat(37)}${CANARY}`.repeat(90)} ${w.fake.token}` }, job.id);
    await until(() => w.posts(CHAT).length > 1, 'the posts');
    await until(() => w.posts(CHAT).some((t) => t.includes('(2/2)') || t.includes('(3/3)')), 'the last post');
    const all = w.posts(CHAT).join('\n').replace(/\n\| /g, '');
    expect(all).toContain(BLANK);
    expect(all).not.toContain(CANARY);
    expect(all).not.toContain('canary-without');
    expect(all).not.toContain(w.fake.token);
  });

  it('says so when the text holds something shaped like a credential', () => {
    const [text] = buildPost({ jobShort: 'j', source: 'ops-pack', text: `use ${['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_')}` }, 4096);
    expect(text!.split(`${MODEL_CLOSE}\n`)[1]).toMatch(/^\nSCREEN: the text holds something shaped like a credential \(.+\)\. Look before you use it\.$/);
  });

  it('is split into messages that fit, in order, with every word', () => {
    const words = Array.from({ length: 1000 }, (_, i) => `word${i}`).join(' ');
    const out = buildPost({ jobShort: 'j', source: 'ops-pack', text: words }, 4096);
    expect(out.length).toBeGreaterThan(1);
    expect(out.length).toBeLessThanOrEqual(MAX_POST_MESSAGES);
    expect(out.every((m) => m.length <= 4096 && m.includes(MODEL_OPEN) && m.includes(MODEL_CLOSE))).toBe(true);
    expect(out[0]).toContain(`message from ops-pack (1/${out.length})`);
    expect(out.flatMap((m) => m.split('\n').filter((l) => l.startsWith('| ')).map((l) => l.slice(2))).join(' ')).toBe(words);
    expect(out.join('\n')).not.toContain('cut the text');
  });

  it('is cut after the last message it may have, and says so there', () => {
    const out = buildPost({ jobShort: 'j', source: 'ops-pack', text: 'line of text\n'.repeat(5000) }, 4096);
    expect(out).toHaveLength(MAX_POST_MESSAGES);
    expect(out.every((m) => m.length <= 4096)).toBe(true);
    expect(out.map((m) => m.includes('Bulig cut the text here: the rest did not fit in 3 messages.'))).toEqual([false, false, true]);
  });
});
