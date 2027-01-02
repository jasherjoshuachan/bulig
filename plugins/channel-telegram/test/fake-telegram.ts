import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Call {
  method: string;
  params: Record<string, any>;
}

interface Pending {
  update_id: number;
  [key: string]: unknown;
}

/** A progress message (ADR 0030): no sound, and its last line names the job. The questions of ADR 0016 have no sound either. */
const isProgress = (params: Record<string, any>): boolean => params.disable_notification === true && /Job [0-9a-f]{8}(?:, a retry of [0-9a-f]{8})?$/.test(String(params.text));

type Fault = { kind: 'status'; status: number; body: unknown } | { kind: 'drop' } | { kind: 'hang' };

/** The fake person who talks to the bot unless a test says otherwise. The harness lists this id in allowedUserIds. */
export const ME = 111;

/**
 * A stand-in for the Telegram Bot API on a local port. It keeps the real rules that matter here:
 * an update is delivered again until a later getUpdates call asks for a higher offset, and a long
 * poll waits for news. Faults can be queued per method to test retries.
 */
export class FakeTelegram {
  readonly calls: Call[] = [];
  readonly token: string;
  private server: Server;
  private updates: Pending[] = [];
  private nextUpdateId = 100;
  private nextMessageId = 1;
  private faults = new Map<string, Fault[]>();
  /** Ids of the progress messages. */
  private silent = new Set<number>();
  private sockets = new Set<import('node:net').Socket>();
  /** Messages to this chat are taken and never answered, except progress messages. */
  hangIn?: number;
  apiBase = '';

  constructor(token = 'fake-token-123') {
    this.token = token;
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.apiBase = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  /** A text message from a chat, sent by ME unless `fromId` names someone else. `null` sends it with no sender at all. */
  say(chatId: number, text: string, fromId: number | null = ME): void {
    this.updates.push({
      update_id: this.nextUpdateId++,
      message: { message_id: this.nextMessageId++, text, chat: { id: chatId }, ...(fromId !== null && { from: { id: fromId } }) },
    });
  }

  /** A text message from ME with extra message fields, such as forward_origin or via_bot. A `from` in `extra` replaces ME. */
  sayWith(chatId: number, text: string, extra: Record<string, unknown>): void {
    this.updates.push({
      update_id: this.nextUpdateId++,
      message: { message_id: this.nextMessageId++, text, chat: { id: chatId }, from: { id: ME, is_bot: false }, ...extra },
    });
  }

  /** A text message from a chat that replies to a message of the bot, sent by ME unless `fromId` names someone else. */
  reply(chatId: number, replyTo: number, text: string, fromId: number = ME): void {
    this.sayWith(chatId, text, { from: { id: fromId, is_bot: false }, reply_to_message: { message_id: replyTo, chat: { id: chatId } } });
  }

  /** A press on an inline button of a message the bot sent, by ME unless `from` says otherwise. */
  press(chatId: number, messageId: number, text: string, data: string, from: Record<string, string | number | boolean> = { id: ME, username: 'jasher' }): void {
    this.updates.push({
      update_id: this.nextUpdateId++,
      callback_query: { id: `cb${this.nextUpdateId}`, data, from, message: { message_id: messageId, text, chat: { id: chatId } } },
    });
  }

  /** The next call of a method fails. 'sendMessage' and 'editMessageText' leave the progress messages alone: those are 'progress.send' and 'progress.edit'. */
  fail(method: string, fault: Fault): void {
    this.faults.set(method, [...(this.faults.get(method) ?? []), fault]);
  }

  of(method: string): Call[] {
    return this.calls.filter((c) => c.method === method);
  }

  /** Every message sent but the progress messages. */
  sent(): Call[] {
    return this.of('sendMessage').filter((c) => !isProgress(c.params));
  }

  /** Every edit of a message that is not a progress message: what a tap does to its card. */
  edits(): Call[] {
    return this.of('editMessageText').filter((c) => !this.silent.has(c.params.message_id));
  }

  /** Text of every message sent to a chat, in order, but for the progress messages: see `progress`. */
  texts(chatId?: number): string[] {
    return this.sent()
      .filter((c) => chatId === undefined || c.params.chat_id === chatId)
      .map((c) => String(c.params.text));
  }

  /** What every progress message in a chat says now, in the order they were sent: the last edit that got through, else the text it was sent with. */
  progress(chatId: number): string[] {
    const now = new Map<number, string>();
    for (const c of this.calls) {
      if (c.params.chat_id !== chatId) continue;
      if (c.method === 'sendMessage' && isProgress(c.params) && c.params.__id !== undefined) now.set(c.params.__id, c.params.text);
      if (c.method === 'editMessageText' && c.params.__ok && now.has(c.params.message_id)) now.set(c.params.message_id, c.params.text);
    }
    return [...now.values()];
  }

  /** The id the fake gave the n-th sent message (they count up from 1 in send order across all sendMessage calls). */
  messageIdOf(index: number): number {
    return this.of('sendMessage').filter((c) => c.params.__id !== undefined)[index]!.params.__id;
  }

  private async handle(req: IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const m = /^\/bot([^/]+)\/(\w+)$/.exec(req.url ?? '');
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (!m || m[1] !== this.token) return send(401, { ok: false, error_code: 401, description: 'Unauthorized' });
    const method = m[2]!;
    const params = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    this.calls.push({ method, params });

    const silent = method === 'sendMessage' && isProgress(params) ? 'progress.send' : method === 'editMessageText' && this.silent.has(params.message_id) ? 'progress.edit' : undefined;
    const fault = this.faults.get(silent ?? method)?.shift();
    if (fault?.kind === 'drop') return void req.socket.destroy();
    if (fault?.kind === 'hang' || (method === 'sendMessage' && !silent && params.chat_id === this.hangIn)) return; // takes the call and never answers
    if (fault?.kind === 'status') return send(fault.status, fault.body);

    if (method === 'getUpdates') {
      const offset: number = params.offset ?? 0;
      this.updates = this.updates.filter((u) => u.update_id >= offset);
      const deadline = Date.now() + Math.min(Number(params.timeout ?? 0) * 1000, 60);
      while (this.updates.length === 0 && Date.now() < deadline && !req.socket.destroyed) await new Promise((r) => setTimeout(r, 5));
      return send(200, { ok: true, result: [...this.updates] });
    }
    if (method === 'sendMessage') {
      const id = this.nextMessageId++;
      params.__id = id;
      if (silent) this.silent.add(id);
      return send(200, { ok: true, result: { message_id: id, chat: { id: params.chat_id }, text: params.text } });
    }
    params.__ok = true;
    return send(200, { ok: true, result: true });
  }
}

/** Wait until a condition holds. Fails the test with the message when it never does. */
export async function until(check: () => boolean | Promise<boolean>, what: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
