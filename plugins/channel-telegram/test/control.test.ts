import { chmodSync, lstatSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkSocketFolder, parseRequest, sendControl, startControlSocket, stopControlSocket } from '../src/control.ts';
import { boot, CHAT, shutdown, startFake } from './harness.ts';
import { until } from './fake-telegram.ts';
import { noUnixSockets, socketDir } from '../../../packages/core/test/unix-sockets.ts';

const dirs: string[] = [];
const shortDir = () => {
  const d = socketDir('bgc-');
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A test that opens a real unix socket. */
const itSocket = it.skipIf(noUnixSockets);

const JOB = '01234567-89ab-4cde-8f01-23456789abcd';

describe('parseRequest', () => {
  it('takes resend and deny, and refuses approve', () => {
    expect(parseRequest(JSON.stringify({ action: 'resend', jobId: JOB }))).toEqual({ action: 'resend', jobId: JOB });
    expect(parseRequest(JSON.stringify({ action: 'deny', jobId: JOB, stageId: 'abc-123' }))).toEqual({ action: 'deny', jobId: JOB, stageId: 'abc-123' });
    expect(parseRequest(JSON.stringify({ action: 'approve', jobId: JOB, stageId: 'abc' }))).toMatch(/approve is a tap on the card/);
  });

  it('refuses a short or odd job id, a deny with no stage, and anything not a JSON object', () => {
    expect(parseRequest(JSON.stringify({ action: 'resend', jobId: '0123' }))).toMatch(/full job id/);
    expect(parseRequest(JSON.stringify({ action: 'deny', jobId: JOB }))).toMatch(/full id of the approval stage/);
    expect(parseRequest(JSON.stringify({ action: 'deny', jobId: JOB, stageId: 'a b' }))).toMatch(/full id of the approval stage/);
    expect(parseRequest('nope')).toBe('not JSON');
    expect(parseRequest('[1]')).toBe('not a JSON object');
    expect(parseRequest('null')).toBe('not a JSON object');
  });
});

describe('the socket', () => {
  itSocket('is 0600, answers one request with one reply, and is removed on stop', async () => {
    const path = join(shortDir(), 'c.sock');
    const seen: unknown[] = [];
    const server = await startControlSocket(path, async (req) => (seen.push(req), { ok: true, message: 'fine' }), () => {});
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(await sendControl(path, { action: 'resend', jobId: JOB })).toEqual({ ok: true, message: 'fine' });
    expect(seen).toEqual([{ action: 'resend', jobId: JOB }]);
    await stopControlSocket(server, path);
    expect(() => lstatSync(path)).toThrow();
  });

  itSocket('stop ends a connection a client keeps open, so it cannot hold up serve', async () => {
    const path = join(shortDir(), 'c.sock');
    const server = await startControlSocket(path, async () => ({ ok: true, message: '' }), () => {});
    const held = createConnection(path);
    await new Promise<void>((r) => held.on('connect', () => r()));
    held.write('{"action":'); // half a request, then nothing
    held.on('error', () => undefined);
    const t = Date.now();
    await stopControlSocket(server, path);
    expect(Date.now() - t).toBeLessThan(2000);
  });

  itSocket('refuses a bad request without calling the handler', async () => {
    const path = join(shortDir(), 'c.sock');
    let called = false;
    const server = await startControlSocket(path, async () => ((called = true), { ok: true, message: '' }), () => {});
    expect(await sendControl(path, { action: 'approve', jobId: JOB } as never)).toMatchObject({ ok: false, message: expect.stringMatching(/approve/) });
    expect(called).toBe(false);
    await stopControlSocket(server, path);
  });

  itSocket('refuses a request longer than the limit', async () => {
    const path = join(shortDir(), 'c.sock');
    const server = await startControlSocket(path, async () => ({ ok: true, message: '' }), () => {});
    const reply = await new Promise<string>((resolve) => {
      const s = createConnection(path);
      let buf = '';
      s.setEncoding('utf8');
      s.on('connect', () => s.write('x'.repeat(5000)));
      s.on('data', (c: string) => (buf += c));
      s.on('end', () => resolve(buf));
      s.on('error', () => resolve(buf));
    });
    expect(JSON.parse(reply)).toEqual({ ok: false, message: 'request too long' });
    await stopControlSocket(server, path);
  });

  itSocket('replaces a socket left by an earlier serve, but never a file that is not a socket', async () => {
    const dir = shortDir();
    const path = join(dir, 'c.sock');
    const first = await startControlSocket(path, async () => ({ ok: true, message: 'one' }), () => {});
    // An earlier serve that died without stop: its socket file is still there.
    await new Promise<void>((r) => first.close(() => r()));
    const second = await startControlSocket(path, async () => ({ ok: true, message: 'two' }), () => {});
    expect((await sendControl(path, { action: 'resend', jobId: JOB })).message).toBe('two');
    await stopControlSocket(second, path);

    const file = join(dir, 'plain');
    writeFileSync(file, 'keep me');
    await expect(startControlSocket(file, async () => ({ ok: true, message: '' }), () => {})).rejects.toThrow(/not a socket/);
    expect(statSync(file).isFile()).toBe(true);
  });

  it('refuses a folder others can write to, or one that is missing', () => {
    const dir = shortDir();
    chmodSync(dir, 0o777);
    expect(() => checkSocketFolder(join(dir, 'c.sock'))).toThrow(/writable by its group or by everyone/);
    chmodSync(dir, 0o700);
    expect(() => checkSocketFolder(join(dir, 'c.sock'))).not.toThrow();
    expect(() => checkSocketFolder(join(dir, 'nope', 'c.sock'))).toThrow(/does not exist/);
  });

  itSocket('sendControl fails with the connect error when no serve listens', async () => {
    await expect(sendControl(join(shortDir(), 'c.sock'), { action: 'resend', jobId: JOB })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('channel-telegram with controlSocket', () => {
  itSocket('resend sends the open card again, even one that arrived', async () => {
    const fake = await startFake();
    const path = join(shortDir(), 'c.sock');
    const b = await boot(fake, { controlSocket: path, resendCardsEverySec: 0 });
    const job = await b.d.waitForApproval('plan', { scope: ['README.md'] });
    await until(() => fake.of('sendMessage').length === 1, 'first card');
    const reply = await sendControl(path, { action: 'resend', jobId: job.id });
    expect(reply).toEqual({ ok: true, message: `sent the plan approval card for job ${job.id} again` });
    const cards = fake.of('sendMessage');
    expect(cards).toHaveLength(2);
    expect(cards[1]!.params.chat_id).toBe(CHAT);
    expect(cards[1]!.params.reply_markup.inline_keyboard[0][0].callback_data).toBe(`ap:${job.id}:plan:${job.ref}`);
    expect(b.d.seen).toEqual([]); // a resend answers nothing
  });

  itSocket('deny with the open stage emits approval.denied marked as from the host, and tells the chat', async () => {
    const fake = await startFake();
    const path = join(shortDir(), 'c.sock');
    const b = await boot(fake, { controlSocket: path });
    const job = await b.d.waitForApproval('merge');
    await until(() => fake.of('sendMessage').length === 1, 'card');
    const reply = await sendControl(path, { action: 'deny', jobId: job.id, stageId: job.stageId });
    expect(reply.ok).toBe(true);
    expect(b.d.seen.map((e) => [e.type, e.source, e.payload])).toEqual([
      ['approval.denied', 'channel-telegram', { jobId: job.id, kind: 'merge', stageId: job.stageId, via: 'host' }],
    ]);
    await until(() => fake.of('sendMessage').some((m) => String(m.params.text).includes('denied from the host')), 'host deny note');
  });

  itSocket('can deny a revert offer, and has no way to approve one', async () => {
    const fake = await startFake();
    const path = join(shortDir(), 'c.sock');
    const b = await boot(fake, { controlSocket: path });
    const job = await b.d.waitForApproval('revert', { url: 'https://example.test/pull/7', headSha: 'c'.repeat(40) });
    await until(() => fake.of('sendMessage').length === 1, 'card');
    const approve = await sendControl(path, { action: 'approve', jobId: job.id, stageId: job.stageId } as never);
    expect(approve).toMatchObject({ ok: false, message: expect.stringMatching(/approve is a tap on the card/) });
    expect(b.d.seen).toEqual([]);
    const reply = await sendControl(path, { action: 'deny', jobId: job.id, stageId: job.stageId });
    expect(reply.ok).toBe(true);
    expect(b.d.seen.map((e) => [e.type, e.payload])).toEqual([['approval.denied', { jobId: job.id, kind: 'revert', stageId: job.stageId, via: 'host' }]]);
    // A denied revert keeps the change: the job ends done, and neither the reply nor the chat says cancelled (ADR 0015).
    expect(reply.message).toBe(`denied the revert approval of job ${job.id}; the change is kept and the job ends done`);
    await until(() => fake.of('sendMessage').some((m) => String(m.params.text).includes('revert approval denied from the host. The change is kept and the job ends done.')), 'host deny note');
    expect(fake.of('sendMessage').some((m) => /cancel/.test(String(m.params.text)))).toBe(false);
  });

  itSocket('refuses a deny for another stage, and anything for a job not waiting', async () => {
    const fake = await startFake();
    const path = join(shortDir(), 'c.sock');
    const b = await boot(fake, { controlSocket: path });
    const job = await b.d.waitForApproval('plan');
    await until(() => fake.of('sendMessage').length === 1, 'card');
    const other = await sendControl(path, { action: 'deny', jobId: job.id, stageId: 'not-the-open-stage' });
    expect(other).toMatchObject({ ok: false, message: expect.stringMatching(/not the open question/) });
    for (const s of await b.d.ctx.jobs.stages(job.id)) await b.d.ctx.jobs.finishStage(s.id, 'passed');
    await b.d.ctx.jobs.setStatus(job.id, 'running');
    expect(await sendControl(path, { action: 'resend', jobId: job.id })).toMatchObject({ ok: false, message: expect.stringMatching(/not waiting for an approval/) });
    expect(await sendControl(path, { action: 'deny', jobId: job.id, stageId: job.stageId })).toMatchObject({ ok: false });
    expect(await sendControl(path, { action: 'resend', jobId: '00000000-0000-4000-8000-000000000000' })).toMatchObject({ ok: false, message: expect.stringMatching(/no job/) });
    expect(b.d.seen).toEqual([]);
  });

  itSocket('has no socket when controlSocket is not set, and removes it on stop', async () => {
    const fake = await startFake();
    const dir = shortDir();
    const path = join(dir, 'c.sock');
    const plain = await boot(fake);
    expect(() => lstatSync(path)).toThrow();
    await shutdown(plain);
    const b = await boot(fake, { controlSocket: path });
    expect(lstatSync(path).isSocket()).toBe(true);
    await shutdown(b);
    expect(() => lstatSync(path)).toThrow();
  });

  it('refuses to start with an empty controlSocket or an unsafe folder', async () => {
    const fake = await startFake();
    await expect(boot(fake, { controlSocket: '  ' })).rejects.toThrow(/controlSocket must be a path/);
    const dir = shortDir();
    chmodSync(dir, 0o777);
    await expect(boot(fake, { controlSocket: join(dir, 'c.sock') })).rejects.toThrow(/writable by its group or by everyone/);
  });
});
