import { createHash, randomUUID } from 'node:crypto';
import { readCredential } from '@bulig/credentials';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { definePlugin, type BuligEvent, type Job, type Plugin, type PluginContext, type Stage } from '@bulig/plugin-sdk';
import { TelegramApi, TelegramError, defaultSleep, type FetchLike, type Sleep } from './api.ts';
import { MIN_SCREEN_CHARS, UNCHECKED_TEXT, blankOutput, canaryKindsIn, mapStrings, type BlankOptions, type BlankResult } from '@bulig/secret-scan';
import { clipText, isBlank, isDraftTitle } from '@bulig/text';
import { buildCard, buildPost, buildShortCard, chunkLines, plainLine } from './card.ts';

export { chunkLines };
import type { Server } from 'node:net';
import { startControlSocket, stopControlSocket, type ControlReply, type ControlRequest } from './control.ts';
import { progressText } from './progress.ts';
import { MONITOR_EVENT, MONITOR_PLUGIN, MONITOR_REPORTS, monitorLine, monitorReportLine } from './monitor.ts';

export { TelegramApi, TelegramError } from './api.ts';
export { sendControl, type ControlReply, type ControlRequest } from './control.ts';
export { progressText, type ProgressInput } from './progress.ts';
export { monitorLine, monitorReportLine, MAX_MONITOR_DETAIL, MAX_MONITOR_TEXT } from './monitor.ts';

/** The credential value that means "no token was installed" (the unit's SetCredential= default). */
const NO_TOKEN = 'none';
/** A token value with the whitespace around it removed, or undefined when that leaves nothing or "none". */
const usableToken = (value: string | undefined): string | undefined => {
  const t = value?.trim();
  return t && t !== NO_TOKEN ? t : undefined;
};

export interface TelegramConfig {
  /** Name of the environment variable that holds the bot token. Default BULIG_TELEGRAM_TOKEN. */
  tokenEnv?: string;
  /** A file name in $CREDENTIALS_DIRECTORY (systemd LoadCredential=) that holds the bot token. Default "telegram-token". It wins over tokenEnv when the file is there, unless it holds "none" (no token installed). */
  tokenCredential?: string;
  /** Only these chats may talk to the bot. Everyone else is ignored without a reply. */
  allowedChatIds: number[];
  /**
   * Required (ADR 0017). Only these Telegram users may use commands or tap Approve and Deny. In a group chat, being in the
   * chat is not enough. The plugin refuses to start without at least one id.
   */
  allowedUserIds: number[];
  /** Short names for repositories, used by /dev. */
  repos?: Record<string, string>;
  /** Default https://api.telegram.org. Tests point this at a local fake. */
  apiBase?: string;
  /** Seconds one getUpdates call waits for news. Default 30. */
  pollTimeoutSec?: number;
  /**
   * How often, in seconds, an approval card that never reached Telegram is sent again. Default 60. It is also sent again
   * on start. 0 turns the timer off (start still sends it).
   */
  resendCardsEverySec?: number;
  /**
   * Path of a unix socket on which a person on this host can ask the running serve to send an open approval card again,
   * or to deny one (`bulig resend`, `bulig deny`). The socket never approves. The file is made 0600 and
   * its folder must belong to the user serve runs as and be writable by nobody else. Not set: no socket. See control.ts.
   */
  controlSocket?: string;
  /**
   * Canary values the kernel was told to plant (ADR 0017 point 5). Every message is screened for them, for the bot token and for the
   * canary marker before it is sent; a hit is blanked in place. `bulig` fills this from the `canaries` of the `worker-claude-code`
   * config, so one list serves every door. Any value carrying the marker is blanked anyway, so this is only for a canary without it.
   */
  canaries?: string[];
}

/** An approval card as it was asked for, and whether every chat it was meant for got it. Kept in plugin state under card:<jobId>. */
interface CardRecord {
  stageId: string;
  payload: Record<string, unknown>;
  sent: boolean;
}
const cardKey = (jobId: string) => `card:${jobId}`;

/**
 * The message that follows a job (ADR 0030): its id in each chat, whether it already says how the job ended, and whether a failure of the
 * job has been told in a message with a sound. Under progress:<jobId>.
 */
interface ProgressRecord {
  messages: Record<string, number>;
  ended: boolean;
  told?: boolean;
}
const progressKey = (jobId: string) => `progress:${jobId}`;

/** What a person said no to, and how a note about it begins. */
const SAID_NO = { plan: 'the plan', files: 'changing more files', merge: 'the merge', revert: 'undoing the change' } as const;
/** A "why not?" message: the job its replies are about, and what was refused. Under why:<chat>:<message id>, so a reply names one job, after a restart too. */
interface WhyRecord {
  jobId: string;
  no: keyof typeof SAID_NO;
}
const whyKey = (chat: number, messageId: number) => `why:${chat}:${messageId}`;

/** The reviewer's words as offered for a job: exactly what Keep saves. Kept after the answer, without the text, so a job is asked about once. Under offer:<jobId>. */
interface OfferRecord {
  text: string;
  sent: boolean;
  answered?: boolean;
}
const OFFER = 'offer:';

export interface TelegramChannelOptions {
  fetch?: FetchLike;
  sleep?: Sleep;
  /** The clock, in milliseconds. Tests set it so job ages are fixed. */
  now?: () => number;
  /** How long /remember and /forget wait for the memory plugin to answer before saying none did. Default 10000. */
  memoryWaitMs?: number;
  /** How long /cancel waits for the job to end before saying it is still open. Default 10000. */
  cancelWaitMs?: number;
  /** How long a failed job may go without its reason before the channel tells it from the record. Default 30000: longer than a write of that reason is retried. */
  reasonWaitMs?: number;
  /**
   * The screen run on every outgoing message (ADR 0017 point 5): a function to use in place of `blankOutput`'s (one that throws), or
   * `false` for none. For tests and the red-team control only, never read from config.
   */
  screen?: false | ((text: string, opts: BlankOptions) => BlankResult);
}

/** A Telegram user as the Bot API sends one. */
export interface TgUser {
  id?: number;
  is_bot?: boolean;
  username?: string;
  first_name?: string;
}

export interface TgMessage {
  message_id: number;
  text?: string;
  chat: { id: number };
  from?: TgUser;
  /** The message this one replies to. */
  reply_to_message?: { message_id?: number };
  /** Set when a message was sent on behalf of a chat (a channel, or an anonymous group admin). */
  sender_chat?: unknown;
  /** The bot a message was sent through (inline mode). */
  via_bot?: unknown;
  forward_origin?: unknown;
  forward_from?: unknown;
  forward_from_chat?: unknown;
  forward_from_message_id?: unknown;
  forward_signature?: unknown;
  forward_sender_name?: unknown;
  forward_date?: unknown;
  is_automatic_forward?: unknown;
}

interface Update {
  update_id: number;
  message?: TgMessage;
  callback_query?: {
    id: string;
    data?: string;
    from?: TgUser;
    message?: { message_id: number; text?: string; chat: { id: number } };
  };
}

/**
 * Every field Telegram has used to mark a forward: `forward_origin` since Bot API 7.0, and the older fields some clients and
 * servers still send. `is_automatic_forward` is a channel post copied into its discussion group.
 */
const FORWARD_FIELDS = [
  'forward_origin',
  'forward_from',
  'forward_from_chat',
  'forward_from_message_id',
  'forward_signature',
  'forward_sender_name',
  'forward_date',
  'is_automatic_forward',
] as const;

/**
 * Why a message cannot be a command, whoever it seems to come from (ADR 0017 point 7), or undefined when it can be. A forward
 * carries someone else's words under an allowed user's name. A bot, a message sent through a bot, and a message sent as a
 * chat are not a person on the list.
 */
export function notACommand(msg: TgMessage): string | undefined {
  if (msg.from?.is_bot === true) return `a message from a bot (user ${msg.from.id ?? 'unknown'})`;
  if (msg.via_bot !== undefined && msg.via_bot !== null) return 'a message sent via a bot';
  if (msg.sender_chat !== undefined && msg.sender_chat !== null) return 'a message sent as a chat';
  const field = FORWARD_FIELDS.find((f) => msg[f] !== undefined && msg[f] !== null && msg[f] !== false);
  if (field) return `a forwarded message (${field}) from user ${msg.from?.id ?? 'unknown'}`;
  return undefined;
}

const MAX_TEXT = 4000;
/** How long a host resend waits for its card to go out before it answers "queued". Under the client's 45 s wait. */
const REPLY_WAIT_MS = 20_000;
/**
 * What a button carries to name its approval stage: 12 characters of a hash of the stage id. Button data is at most 64
 * bytes, too few for a job id and a whole stage id; ap:<36-char job id>:merge:<12> is 58. A hash, not a prefix, because
 * stage ids from one store can share their first characters. The channel turns it back into the full id before emitting.
 */
const stageRef = (stageId: string): string => createHash('sha256').update(stageId).digest('base64url').slice(0, 12);
const SUBSCRIPTIONS = [
  'kernel.started',
  'approval.requested',
  'job.status',
  'stage.completed',
  'stage.checked',
  'stage.screened',
  'stage.failed',
  'worktree.failed',
  'pr.opened',
  'pr.failed',
  'pr.merged',
  'merge.refused',
  'merge.failed',
  'deploy.done',
  'deploy.failed',
  'live.passed',
  'live.failed',
  'revert.opened',
  'revert.failed',
  'pipeline.failed',
];

/** What else moves a job's progress message: the next step has begun. Apart from the list above, whose order must not change. */
const STEP_BEGINS = ['worktree.requested', 'stage.requested', 'sync.requested', 'pr.requested', 'checks.requested', 'merge.requested', 'deploy.requested', 'live.requested', 'revert.requested', 'worktree.reset.requested'];

/** A plugin's own text for the chat (ADR 0021). Emitting it needs the capability channel.post; the kernel checks that. */
const POST_EVENT = 'channel.post.requested';

const short = (id?: string) => (id ?? '--------').slice(0, 8);
const one = (s: unknown, n = 200) => clipText(String(s ?? '').replace(/\s+/g, ' ').trim(), n);
const MAX_FILE_LINES = 20;
/** "- path" lines for a list of paths, cut at `max` with a count of the rest. Empty when the value is not a list of strings. */
const bullets = (list: unknown, max: number): string[] => {
  if (!Array.isArray(list)) return [];
  const items = list.filter((x): x is string => typeof x === 'string' && x !== '').map((x) => one(x, 200));
  const lines = items.slice(0, max).map((x) => `- ${x}`);
  if (items.length > max) lines.push(`... and ${items.length - max} more`);
  return lines;
};
const clip = (s: string) => (s.length > MAX_TEXT ? `${clipText(s, MAX_TEXT - 20)}\n[cut]` : s);
const human = (status: string) => status.replace('_', ' ');
const expandHome = (p: string) => (p === '~' ? homedir() : p.startsWith('~/') ? `${homedir()}/${p.slice(2)}` : p);

const STATUS_LIMIT = 10;
const ENDED = ['done', 'failed', 'cancelled'];
/** "45s", "12m", "3h", "2d": how long ago, in the biggest whole unit. */
const ago = (ms: number): string => {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
};

const HELP = [
  'Commands',
  '/dev <repo> <title>   start a job. Put the issue text on the next lines.',
  '/status [jobId]       your jobs, newest first, or one job',
  '/history <jobId>      the stages of a job',
  '/cancel [jobId]       stop a job. Without an id, stops the only active one. After a merge it stops the watching; the change stays.',
  '/retry <jobId>        run a failed or cancelled job again, with a new plan approval',
  '/remember [repo] <note>  keep a note for every repo, or for one repo when its name comes first',
  '/forget <id>          remove a note by the id /remember gave',
  '/help                 this text',
  '',
  'Plan, merge and revert approvals arrive here with Approve and Deny buttons. Denying a revert keeps the change.',
  'With memory on, I ask why after a Deny, and offer to keep what the AI reviewer sent back. You can ignore both.',
  'Each job has one silent message here that keeps itself up to date. A new message about a job comes only when it failed or needs you.',
  'Details under a card shows the technical text.',
].join('\n');

/**
 * A person's notes (ADR 0016 point 3). /remember and /forget are turned into `memory.add.requested` and
 * `memory.remove.requested`; the memory plugin, which holds `memory.write`, does the change and answers with one of
 * MEMORY_REPLIES carrying the `ref` this channel sent. No memory plugin: nothing answers, and the wait says so.
 */
const MEMORY_REPLIES = ['memory.added', 'memory.removed', 'memory.refused'];
/** Answers are believed only from the plugin of this name. Any plugin that listens to the requests sees their ref. */
const MEMORY_PLUGIN = 'memory';
/** What the memory plugin asks a person: why they said no, and whether to keep the reviewer's words (ADR 0016, 3 Jan 2027). */
const MEMORY_ASKS = ['memory.reason.requested', 'memory.keep.requested'] as const;
/** The longest note the memory plugin keeps, after it is flattened to one line. */
export const MAX_NOTE = 500;
/** A record id as the memory plugin makes them. */
const NOTE_ID = /^[0-9a-f]{1,32}$/;
/** Credential kind names (from the memory plugin's screen) are shown only when they look like one. */
const KIND = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEFAULT_MEMORY_WAIT_MS = 10_000;
/** The note as the memory plugin will store it: control characters and runs of space become one space. */
const flattenNote = (s: string) => s.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * What `/remember` asked for. `<repo> <note>` when the first word is a repo alias from the config, otherwise the whole text
 * is a note for every repo. A string is the reply to send instead (usage, or too long).
 */
export function parseRemember(text: string, repos: Readonly<Record<string, string>>): { note: string; alias?: string } | string {
  const usage = 'Usage: /remember <note>, or /remember <repo> <note> for one repo.';
  const flat = flattenNote(text);
  if (!flat) return usage;
  const [first = '', ...rest] = flat.split(' ');
  const alias = Object.hasOwn(repos, first) ? first : undefined;
  const note = alias ? rest.join(' ') : flat;
  if (!note) return usage;
  if (note.length > MAX_NOTE) return `That note is ${note.length} characters. A note can be at most ${MAX_NOTE}, so it was not sent.`;
  return alias ? { note, alias } : { note };
}

/** The reply to the person for a memory plugin's answer. Never carries the note text: the answers do not have it. */
export function memoryReply(type: string, p: Record<string, unknown>, asked: 'add' | 'remove'): string {
  const id = typeof p.id === 'string' && NOTE_ID.test(p.id) ? p.id : undefined;
  if (type === 'memory.added') {
    const scope = typeof p.scope === 'string' && p.scope.startsWith('repo:') ? `for ${one(p.scope.slice(5), 64)}` : 'for every repo';
    return id ? `Remembered ${scope}, id ${id}. Send /forget ${id} to remove it.` : `Remembered ${scope}.`;
  }
  if (type === 'memory.removed') return p.removed === true ? `Forgot ${id ?? 'that note'}.` : `No note has the id ${id ?? 'you sent'}, so nothing was removed.`;
  const not = asked === 'add' ? 'Not saved to memory' : 'Not removed';
  const kinds = Array.isArray(p.kinds) ? p.kinds.filter((k): k is string => typeof k === 'string' && KIND.test(k)).slice(0, 10) : [];
  switch (p.reason) {
    case 'credential':
      // The note did travel: the request event that carried it is in Bulig's event log like every event, and the chat keeps it.
      return `${not}: it looks like a credential${kinds.length ? ` (${kinds.join(', ')})` : ''}. The message is still in this chat and in Bulig's event log, so rotate it.`;
    case 'too-long':
      return `${not}: the note is too long (at most ${MAX_NOTE} characters).`;
    case 'full':
      return `${not}: that repo, or the notes for every repo, already holds as many notes as it can.`;
    case 'not-granted':
      return `${not}: the memory plugin is not granted memory.write.`;
    case 'not-a-channel':
      return `${not}: the memory plugin does not take notes from this channel (see its personSources).`;
    default:
      return `${not}: the memory plugin refused it as invalid.`;
  }
}

/** A link from a check is shown only if it is a plain https URL: no other scheme, no spaces, no control or bidi characters, no user@host. */
export function safeLink(link: unknown): boolean {
  if (typeof link !== 'string' || link.length === 0 || link.length > 500) return false;
  // Controls, spaces, zero-width characters, and the bidi marks and overrides that can make a link read as a different address.
  if (/[\s\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/.test(link)) return false;
  try {
    const url = new URL(link);
    // user@host hides the real host behind a name that looks like one.
    return url.protocol === 'https:' && !url.username && !url.password && !/^https:\/\/[^/?#]*@/i.test(link);
  } catch {
    return false;
  }
}

/** A line per failing check that has a safe link: "name: link". Empty when there is none. */
const checkLinks = (checks: unknown): string =>
  (Array.isArray(checks) ? checks : [])
    .map((c) => c as { name?: unknown; link?: unknown })
    .filter((c) => safeLink(c.link))
    .map((c) => `\n${one(c.name, 80)}: ${String(c.link)}`)
    .join('');

const outOf = (s: Stage | undefined): Record<string, unknown> => (s?.output && typeof s.output === 'object' ? (s.output as Record<string, unknown>) : {});

/**
 * What the Eyes stages (ADR 0015) found after the merge, in one line for /status. Undefined when the job has none. Reads only the
 * stages after the last merge stage that passed, and the newest of each name.
 */
export function eyesOutcome(stages: Stage[]): string | undefined {
  let at = -1;
  stages.forEach((s, i) => {
    if (s.name === 'merge' && s.status === 'passed') at = i;
  });
  if (at < 0) return undefined;
  const after = stages.slice(at + 1);
  const last = (name: string) => [...after].reverse().find((s) => s.name === name);
  const deploy = last('deploy');
  if (!deploy) return undefined;
  const parts: string[] = [];
  const d = outOf(deploy);
  if (deploy.status === 'running') parts.push('waiting for the deploy');
  else if (d.stopped) parts.push('watching stopped');
  else if (typeof d.skipped === 'string') parts.push(`no live check (${one(d.skipped, 120)})`);
  else if (deploy.status === 'passed') parts.push(`deployed ${String(d.deployedSha ?? d.sha ?? '').slice(0, 7)}`.trim());
  else parts.push(d.kind === 'failed' ? 'deploy FAILED' : `deploy not confirmed (${one(d.kind ?? 'error', 20)})`);
  const live = last('live');
  if (live) {
    const l = outOf(live);
    if (live.status === 'running') parts.push('checking the live site');
    else if (l.stopped) parts.push('watching stopped');
    else if (live.status === 'passed') parts.push('live check passed');
    else parts.push(l.kind === 'failing' ? 'live check FAILED' : 'live check could not run');
  }
  const ask = last('approve-revert');
  if (ask) {
    const a = outOf(ask);
    if (ask.status === 'running') parts.push('revert offered, waiting for your answer');
    else if (ask.status === 'passed') parts.push('revert approved');
    else parts.push(a.stopped ? 'revert offer stopped' : 'revert denied, change kept');
  }
  const revert = last('revert');
  if (revert) {
    const r = outOf(revert);
    if (revert.status === 'running') parts.push('opening the revert PR');
    else if (revert.status === 'passed') parts.push(`revert PR ${one(r.url, 200)} (not merged)`);
    else parts.push(Array.isArray(r.conflicts) && r.conflicts.length ? 'revert conflicts, revert by hand' : 'revert PR not opened');
  }
  return `After the merge: ${parts.join(', ')}.`;
}

/**
 * The message an event gets of its own, with a sound: a failure, or something the person has to do. Undefined for everything else, which
 * shows on the job's progress message (ADR 0030). A failed stage or merge is not here: the job fails with the same reason right after it.
 */
export function newsLine(e: BuligEvent): string | undefined {
  const p = (e.payload ?? {}) as Record<string, unknown>;
  const tag = `[${short(e.jobId)}]`;
  switch (e.type) {
    case 'merge.refused':
      return `${tag} merge refused: ${one(p.reason, 300)}`;
    // Eyes (ADR 0015): what happened after the merge.
    case 'deploy.failed':
      return p.kind === 'failed' ? `${tag} deploy FAILED: ${one(p.reason, 300)}` : `${tag} deploy not confirmed (${one(p.kind, 20)}): ${one(p.reason, 300)}`;
    case 'live.failed':
      return p.kind === 'failing' ? `${tag} live check FAILED: ${one(p.reason, 400)}` : `${tag} live check could not run: ${one(p.reason, 300)}`;
    case 'revert.opened':
      return `${tag} revert PR opened: ${one(p.url)}\nIt is not merged. Merge it on GitHub once its checks pass.`;
    case 'revert.failed': {
      const files = bullets(p.conflicts, MAX_FILE_LINES);
      return `${tag} revert PR not opened: ${one(p.error, 400)}${files.length ? `\nConflicting files (revert by hand):\n${files.join('\n')}` : ''}`;
    }
    case 'pipeline.failed': {
      const files = bullets(p.outOfScope, MAX_FILE_LINES);
      // The reason says what to do. Checks that failed come with their names (already in the reason) and links when GitHub gave them.
      const unfinished = typeof p.unfinished === 'string' && p.unfinished ? `\nThe work so far, NOT ready to merge: ${one(p.unfinished)}` : '';
      const facts = Array.isArray(p.facts) ? p.facts.slice(0, 20).filter((f): f is string => typeof f === 'string' && f !== '').map((f) => `\n${one(f, 300)}`).join('') : '';
      return `${tag} job failed: ${one(p.reason, 400)}${unfinished}${facts}${checkLinks(p.checks)}${files.length ? `\nFiles outside the approved scope:\n${files.join('\n')}` : ''}`;
    }
    default:
      return undefined;
  }
}

/**
 * The Telegram channel. Long-polls the Bot API, takes commands from allowed chats only, shows
 * progress, and turns the Approve and Deny buttons into approval events.
 *
 * Jobs are created with ctx.jobs.create: the "job.*" event names belong to the kernel, so a plugin
 * cannot emit a request event for another brick to act on, and the kernel announces job.created itself.
 */
export function createTelegramChannel(options: TelegramChannelOptions = {}): Plugin {
  const ac = new AbortController(); // stops the poll loop
  const sendAc = new AbortController(); // stops sending, a little later, so the last lines go out
  let drain: () => Promise<void> = async () => {};
  let loop: Promise<void> | undefined;
  let controlServer: Server | undefined;
  let controlPath: string | undefined;
  /** /remember and /forget waiting for the memory plugin's answer, by the ref they sent. Cleared on stop. */
  const memoryWaits = new Map<string, { chat: number; asked: 'add' | 'remove'; timer: ReturnType<typeof setTimeout> }>();

  /** Failed jobs whose reason has not come yet. Cleared on stop. */
  const reasonWaits = new Map<string, ReturnType<typeof setTimeout>>();

  return definePlugin({
    manifest: {
      name: 'channel-telegram',
      version: '0.1.0',
      sdk: '1',
      description: 'Run Bulig from Telegram: start jobs, watch progress, tap to approve.',
      provides: { commands: ['dev', 'status', 'history', 'cancel', 'retry', 'remember', 'forget', 'help'] },
      subscribes: [...SUBSCRIPTIONS, ...MEMORY_REPLIES, MONITOR_EVENT, POST_EVENT, ...MONITOR_REPORTS, ...STEP_BEGINS, ...MEMORY_ASKS],
      emits: ['approval.granted', 'approval.denied', 'cancel.requested', 'memory.add.requested', 'memory.remove.requested', 'output.screened'],
      needs: ['channel.send:telegram', 'approval.grant'],
    },

    async register(ctx: PluginContext) {
      ctx.require('channel.send:telegram');
      ctx.require('approval.grant');
      const cfg = ctx.config as unknown as TelegramConfig;
      const tokenEnv = cfg.tokenEnv ?? 'BULIG_TELEGRAM_TOKEN';
      // "none" is bulig.service's SetCredential= default, used when no token file was installed (systemd refuses to start a unit whose
      // LoadCredential= file is missing). It means no token, the same as no credential, so it is never sent to Telegram as one. Spaces
      // and newlines around a value are dropped first, so a hand-written "none " or an empty line also counts as no token.
      const token = usableToken(readCredential(cfg.tokenCredential ?? 'telegram-token')) ?? usableToken(process.env[tokenEnv]);
      if (!token) throw new Error(`channel-telegram: the bot token is not set. Export it as ${tokenEnv}${cfg.tokenCredential ? `, or add the credential ${cfg.tokenCredential}` : ' (or give the unit a telegram-token credential)'}.`);
      const allowed = cfg.allowedChatIds;
      if (!Array.isArray(allowed) || allowed.length === 0 || !allowed.every((n) => Number.isInteger(n))) {
        throw new Error('channel-telegram: allowedChatIds must list at least one chat id (numbers).');
      }
      // ADR 0017: without this list anyone in an allowed chat could start a job and approve it, so there is no default.
      const users = cfg.allowedUserIds as unknown;
      if (users === undefined || users === null) {
        throw new Error(
          'channel-telegram: allowedUserIds is required. Set it in the channel-telegram config to the Telegram user ids that may give commands and tap Approve or Deny, for example "allowedUserIds": [123456789]. Your id is the "from":{"id":...} number in a getUpdates answer.',
        );
      }
      if (!Array.isArray(users) || users.length === 0 || !users.every((n) => Number.isInteger(n))) {
        throw new Error('channel-telegram: allowedUserIds must list at least one Telegram user id (whole numbers).');
      }
      const allowedUsers: readonly number[] = users;
      /** May this Telegram user give orders and approve? A sender with no id never may. */
      const userAllowed = (id: number | undefined): boolean => id !== undefined && allowedUsers.includes(id);
      const repos = cfg.repos ?? {};

      const canaries = cfg.canaries as unknown;
      if (canaries !== undefined && (!Array.isArray(canaries) || !canaries.every((c) => typeof c === 'string'))) {
        throw new Error('channel-telegram: canaries must be a list of strings.');
      }
      if ((canaries as string[] | undefined)?.some((x) => [...x].length < MIN_SCREEN_CHARS)) {
        throw new Error('channel-telegram: a canary is empty or shorter than ' + MIN_SCREEN_CHARS + ' characters, which no screen looks for.');
      }
      // ADR 0017 point 5, the output door: what this side holds is the bot token, the kernel's canaries and the canary marker. A hit is
      // blanked in place, so the message still goes out and the person sees that something was held back. Never logged: only that it was.
      const heldHere: BlankOptions = { known: [token], canaries: (canaries as string[] | undefined) ?? [] };
      // A blanked canary is recorded as kinds only, so the watchdog can page (ADR 0017, Decision 5). The same kinds for the same
      // job again within ten minutes are not recorded: one card is screened field by field and sent again.
      const recorded = new Map<string, number>();
      const record = (text: string, jobId: string | undefined) => {
        try {
          const kinds = canaryKindsIn(text, heldHere.canaries);
          const key = `${jobId ?? ''} ${kinds.join(',')}`;
          if (!kinds.length || Date.now() - (recorded.get(key) ?? 0) < 600_000) return;
          ctx.emit('output.screened', { screen: { blanked: true, kinds, fields: [] } }, jobId || undefined);
          recorded.set(key, Date.now());
        } catch {
          ctx.log.warn('channel-telegram: a blanked canary could not be recorded');
        }
      };
      /** The text with every hit blanked, not yet cut. `jobId` is the job the text is about, if any: a hit is recorded under it. */
      const blankText = (text: string, jobId?: string): string => {
        if (options.screen === false) return text;
        let r: BlankResult;
        try {
          r = (options.screen ?? blankOutput)(text, heldHere);
        } catch {
          // A screen that fails cannot say the text is clean, so the text is held back whole and the person is told so.
          r = { text: UNCHECKED_TEXT, blanked: true, unchecked: true };
        }
        if (r.blanked) ctx.log.warn(r.unchecked ? 'channel-telegram: the screen could not check an outgoing message, so it was held back whole' : 'channel-telegram: blanked a held value in an outgoing message');
        if (r.blanked && !r.unchecked) record(text, jobId);
        return r.text;
      };
      /** Every string of a payload blanked whole, before any field is cut to fit a line (a cut inside a value would leave a piece). */
      const blankAll = <T,>(v: T, jobId?: string): T => mapStrings(v, (t) => blankText(t, jobId));
      /** The last screen, on the finished message, then the cut to fit. */
      const shown = (text: string, jobId?: string): string => clip(blankText(text, jobId));

      const sleep = options.sleep ?? defaultSleep;
      const base = {
        apiBase: (cfg.apiBase ?? 'https://api.telegram.org').replace(/\/+$/, ''),
        token,
        fetch: options.fetch ?? fetch,
        sleep,
        warn: (m: string) => ctx.log.warn(`channel-telegram: ${m}`),
      };
      const pollApi = new TelegramApi({ ...base, signal: ac.signal });
      const api = new TelegramApi({ ...base, signal: sendAc.signal });

      // ----- sending -----

      // One send at a time, in order. A failed send is logged and never blocks the next one.
      let queue: Promise<void> = Promise.resolve();
      const later = (task: () => Promise<unknown>) => {
        queue = queue.then(task).then(
          () => undefined,
          (err: unknown) => ctx.log.warn(`channel-telegram: send failed: ${err instanceof Error ? err.message : String(err)}`),
        );
      };
      /** Where news about a job goes: the chat that started it, else every allowed chat. */
      // Chats set this run, filled in before any await, so the first news about a new job never goes to every chat while its save is in flight.
      const chatOf = new Map<string, number>();
      // Jobs this plugin is creating right now. Creating a job is async, and the kernel announces the new job before the call
      // returns, so news about it can be ready to send before chatOf is filled in. Sends wait for these first.
      const creating = new Set<Promise<unknown>>();
      /** The chat that started a job. Undefined when none did, or none is on record. */
      const originOf = async (jobId: string): Promise<number | undefined> => {
        if (!chatOf.has(jobId) && creating.size > 0) await Promise.allSettled([...creating]);
        return chatOf.get(jobId) ?? (await ctx.state.get<number>(`chat:${jobId}`));
      };
      const targets = async (jobId?: string): Promise<number[]> => {
        const origin = jobId ? await originOf(jobId) : undefined;
        return origin !== undefined ? [origin] : allowed;
      };
      const say = (chats: number[], text: string, extra: Record<string, unknown> = {}) =>
        later(async () => {
          for (const chat_id of chats) await api.call('sendMessage', { chat_id, text: shown(text), ...extra });
        });
      const sayJob = (jobId: string | undefined, line: string | (() => Promise<string>), extra: Record<string, unknown> = {}) =>
        later(async () => {
          const text = typeof line === 'string' ? line : await line();
          for (const chat_id of await targets(jobId)) await api.call('sendMessage', { chat_id, text: shown(text, jobId), ...extra });
        });

      drain = async () => {
        // The poll loop first: the update it is on may still add a line. It can also be waiting on a send Telegram never answers, and
        // only the abort ends that, so the loop is inside the limit too.
        await Promise.race([Promise.resolve(loop).then(() => queue), defaultSleep(3000, sendAc.signal)]);
        sendAc.abort();
      };

      // ----- what Bulig tells you -----

      /** A draft job (ADR 0019) that ended at its PR. "job done" would read as merged. A record that cannot be read counts as no. */
      const endedAsDraft = async (jobId: string): Promise<boolean> => {
        try {
          const job = await ctx.jobs.get(jobId);
          if (!job || !isDraftTitle(job.title)) return false;
          const passed = (await ctx.jobs.stages(jobId)).filter((s) => s.status === 'passed').map((s) => s.name);
          return passed.includes('pr') && !passed.includes('merge');
        } catch {
          return false;
        }
      };

      // The memory plugin's answer to a /remember or /forget sent from here. Answers with no ref, or one this run did not send
      // (lessons written at job end, another channel's notes), are not ours and are ignored, and so is any answer not from memory.
      for (const type of MEMORY_REPLIES) {
        ctx.on(type, (e) => {
          if (e.source !== MEMORY_PLUGIN) return;
          const p = (e.payload ?? {}) as Record<string, unknown>;
          const wait = typeof p.ref === 'string' ? memoryWaits.get(p.ref) : undefined;
          if (!wait) return;
          clearTimeout(wait.timer);
          memoryWaits.delete(p.ref as string);
          say([wait.chat], memoryReply(e.type, blankAll(p, e.jobId), wait.asked));
        });
      }

      // A monitor check changed state (ADR 0016 point 7): one short line to every allowed chat. Believed only from the monitor plugin.
      ctx.on(MONITOR_EVENT, (e) => {
        if (e.source !== MONITOR_PLUGIN) return;
        const line = monitorLine(blankAll(e.payload, e.jobId));
        if (line) say(allowed, line);
        else ctx.log.warn('channel-telegram: a monitor.changed event did not have the shape the monitor gives it, so it was not posted');
      });

      for (const pattern of SUBSCRIPTIONS) {
        ctx.on(pattern, (e) => {
          if (e.type === 'kernel.started') {
            queueResend();
            return later(() => catchUp());
          }
          refresh(e.jobId); // before the news, so the message above a card or a failure already says the same
          if (e.type === 'approval.requested') return askForApproval(e);
          const to = e.type === 'job.status' ? (e.payload as { to?: string } | null)?.to : undefined;
          if (e.jobId && to === 'done') return sayIfDraft(e.jobId);
          if (e.jobId && to === 'failed') return awaitReason(e.jobId);
          if (e.jobId && (e.type === 'pr.merged' || e.type === 'merge.failed')) return sayIfCancelled(e.jobId, e.type === 'pr.merged', blankAll(e.payload, e.jobId));
          const line = newsLine({ ...e, payload: blankAll(e.payload, e.jobId) });
          if (e.jobId && line && e.type === 'pipeline.failed') return tellFailure(e.jobId, line);
          if (line) sayJob(e.jobId, line);
        });
      }

      // Subscribed after the rest: a handler's place in the plugin is part of the ids of the events it causes, and those must not move with a release.
      // A plugin's own text (ADR 0021). Unlike other news it never goes to every chat: with no chat on record it is dropped. The whole text
      // is blanked before it is split, so a held value cannot be cut in two by a message's end, and each message is screened again.
      ctx.on(POST_EVENT, (e) => {
        const { jobId, source } = e;
        const text = (e.payload as { text?: unknown } | null)?.text;
        if (!jobId || typeof text !== 'string' || isBlank(text)) {
          ctx.log.warn(`channel-telegram: dropped a post from ${source}: it names no job, or has no text`);
          return;
        }
        later(async () => {
          const chat_id = await originOf(jobId);
          // A chat taken off the list since the job began gets nothing either.
          if (chat_id === undefined || !allowed.includes(chat_id)) {
            ctx.log.warn(`channel-telegram: dropped a post from ${source} on job ${jobId}: no chat in allowedChatIds started that job`);
            return;
          }
          for (const piece of buildPost({ jobShort: short(jobId), source, text: blankText(text, jobId) }, MAX_TEXT)) {
            await api.call('sendMessage', { chat_id, text: shown(piece, jobId) });
          }
        });
      });

      // The monitor's daily reports (ADR 0016 point 8), believed only from the monitor plugin. After the posts above for the reason given there.
      for (const type of MONITOR_REPORTS) {
        ctx.on(type, (e) => {
          if (e.source !== MONITOR_PLUGIN) return;
          const line = monitorReportLine(blankAll(e.payload, e.jobId));
          if (line) say(allowed, line);
          else ctx.log.warn(`channel-telegram: a ${type} event had no summary, so it was not posted`);
        });
      }

      // Last, for the same reason. A step that begins moves the job's progress message on.
      for (const type of STEP_BEGINS) ctx.on(type, (e) => refresh(e.jobId));

      // ----- what memory asks (ADR 0016, 3 Jan 2027): why a person said no, and whether to keep the reviewer's words -----

      // Both are optional, so both go without a sound (ADR 0030), one try at a time, and no job waits for them.
      ctx.on(MEMORY_ASKS[0], (e) => {
        const stageId = (e.payload as { stageId?: unknown } | null)?.stageId;
        const no = e.source === MEMORY_PLUGIN && typeof stageId === 'string' ? denied.get(stageId) : undefined;
        if (!e.jobId || !no || no.asked) return;
        no.asked = true;
        later(() => askWhy(e.jobId!, no.chat, no.kind));
      });
      ctx.on(MEMORY_ASKS[1], (e) => {
        const text = (e.payload as { text?: unknown } | null)?.text;
        if (e.source !== MEMORY_PLUGIN || !e.jobId || typeof text !== 'string') return;
        offer(e.jobId, text);
      });

      /** Approval stages answered by a tap in this run: where, and whether there is nothing (more) to ask. The first tap is the one that counts. Another way to say no has no one to ask. */
      const denied = new Map<string, { chat: number; kind: string; asked: boolean }>();

      /** The job's title in quotes, for a line of Bulig's. Empty when the job cannot be read. */
      const titleOf = async (jobId: string): Promise<string> => {
        const job = await ctx.jobs.get(jobId).catch(() => undefined);
        return job ? `"${plainLine(blankText(job.title, jobId), 200)}"` : 'the job';
      };

      async function askWhy(jobId: string, chat: number, kind: string): Promise<void> {
        const title = await titleOf(jobId);
        const card = await ctx.state.get<CardRecord>(cardKey(jobId));
        const files = kind === 'plan' && Array.isArray(card?.payload.plain) && card.payload.plain.some((x) => (x as { from?: unknown } | null)?.from === 'test');
        const what = kind === 'revert' ? `The change from ${title} stays.` : `Stopped: ${title}.`;
        const sent = await api.call<{ message_id: number }>(
          'sendMessage',
          { chat_id: chat, text: shown(`${what} Why not? Reply to this message and I'll remember it. No reply needed.`, jobId), disable_notification: true },
          { maxAttempts: 1 },
        );
        await ctx.state.set(whyKey(chat, sent.message_id), { jobId, no: files ? 'files' : (kind as WhyRecord['no']) } satisfies WhyRecord);
      }

      /** Send a person's reason to memory, as a note on the repo of the job it is about. Each reply to the same question is one more note. */
      async function answerWhy(chat: number, { jobId, no }: WhyRecord, text: string): Promise<void> {
        const job = await ctx.jobs.get(jobId);
        if (!job) return say([chat], 'That job is no longer on record, so I did not keep your answer.');
        const lead = `A person said no to ${SAID_NO[no]}`;
        const answer = flattenNote(text);
        // The title goes in whole or not at all: a cut could leave a piece of something the screen would have found.
        const full = `${lead}, in the job "${job.title}": ${answer}`;
        const note = full.length <= MAX_NOTE ? full : `${lead}: ${answer}`;
        const most = MAX_NOTE - lead.length - 2;
        if (note.length > MAX_NOTE) return say([chat], `That answer is ${answer.length} characters. It can be at most ${most}, so I did not keep it. Reply again with a shorter one.`);
        askMemory(chat, 'add', 'memory.add.requested', { text: note, type: 'correction', repo: job.repo }, 'Sent your answer to memory', jobId);
      }

      /** True when an offer may be on record that reached no chat: on start, and after a send that failed. */
      let offersLeft = true;
      /** Jobs whose offer went out in this run, so a store that could not note it does not make the timer send it again. */
      const sentOffers = new Set<string>();
      /** Offer the reviewer's words, once per job. What is on record is what the message shows and what Keep saves. */
      function offer(jobId: string, raw: string): void {
        later(async () => {
          if (await ctx.state.get(`${OFFER}${jobId}`)) return;
          const text = plainLine(raw, MAX_NOTE);
          // A note is saved as shown, so one with a held value in it is not offered with a blank in its place.
          if (!text || raw.length > MAX_NOTE || blankText(text, jobId) !== text) return ctx.log.warn(`channel-telegram: did not offer the reviewer's words on job ${jobId}: they cannot be shown as they are`);
          const record: OfferRecord = { text, sent: false };
          await ctx.state.set(`${OFFER}${jobId}`, record);
          await sendOffer(jobId, record);
        });
      }

      async function sendOffer(jobId: string, record: OfferRecord): Promise<void> {
        const text = [`${await titleOf(jobId)}: the AI reviewer sent this job back. Keep this note for next time?`, '', `| ${record.text}`, '', "These are the AI's words. Nothing is saved unless you tap Keep."].join('\n');
        const reply_markup = { inline_keyboard: [[{ text: 'Keep', callback_data: `kp:${jobId}` }, { text: 'Skip', callback_data: `sk:${jobId}` }]] };
        let sent = false;
        const chats = await targets(jobId);
        /** Every chat said no for good (the bot is blocked, the chat is gone), so another try would hear the same. */
        let refused = chats.length > 0;
        for (const chat_id of chats) {
          try {
            await api.call('sendMessage', { chat_id, text: shown(text, jobId), disable_notification: true, reply_markup }, { maxAttempts: 1 });
          } catch (err) {
            if (!(err instanceof TelegramError && (err.code === 400 || err.code === 403))) refused = false;
            ctx.log.warn(`channel-telegram: the reviewer's words on job ${jobId} could not be offered in a chat: ${err instanceof Error ? err.message : String(err)}`);
            continue;
          }
          if (sent) continue;
          // Noted at the first chat that took it: a person there can answer while the next chat is still being tried, and that answer stays.
          sent = true;
          sentOffers.add(jobId);
          if (!(await ctx.state.get<OfferRecord>(`${OFFER}${jobId}`))?.answered) await ctx.state.set(`${OFFER}${jobId}`, { ...record, sent });
        }
        if (sent) return;
        // Given up, it reads as answered: an offer is optional, and nothing was kept.
        if (refused) await ctx.state.set(`${OFFER}${jobId}`, { text: '', sent: true, answered: true } satisfies OfferRecord);
        else offersLeft = true;
      }

      /** Send each offer that reached no chat. */
      async function resendOffers(): Promise<void> {
        if (!offersLeft) return;
        offersLeft = false;
        try {
          for (const { key, value } of await ctx.state.list<OfferRecord>(OFFER)) if (!value.sent && !sentOffers.has(key.slice(OFFER.length))) await sendOffer(key.slice(OFFER.length), value);
        } catch (err) {
          // The store can fail for a moment. What else the timer does must still run.
          offersLeft = true;
          ctx.log.warn(`channel-telegram: could not look for unsent offers: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // ----- the message that follows a job (ADR 0030) -----

      /** What each chat's message says now, by chat and message id. Lost on a restart: then Telegram says that nothing changed. */
      const showing = new Map<string, string>();
      const refreshing = new Set<string>();
      /** Bring a job's progress message up to date. One at a time in the queue: it reads the record when it runs, so it covers every event before that. */
      function refresh(jobId: string | undefined): void {
        if (!jobId || refreshing.has(jobId)) return;
        refreshing.add(jobId);
        later(async () => {
          refreshing.delete(jobId);
          unsettled.add(jobId); // until it went well
          await showProgress(jobId);
        });
      }

      async function showProgress(jobId: string): Promise<void> {
        const job = await ctx.jobs.get(jobId);
        if (!job) return void unsettled.delete(jobId);
        const stages = await ctx.jobs.stages(jobId);
        const ended = ENDED.includes(job.status);
        const merge = stages.findLastIndex((s) => s.name === 'merge');
        const retryOf = await ctx.state.get<string>(`retry-of:${jobId}`);
        const text = shown(
          progressText({
            jobShort: short(jobId),
            status: job.status,
            alias: aliasOf(job.repo),
            title: blankText(job.title, jobId),
            stages,
            // Blanked before it is cut to a line. Only the stages it reads, since the others hold long texts.
            eyes: ended && merge >= 0 ? eyesOutcome(blankAll(stages.slice(merge), jobId)) : undefined,
            retryOf: retryOf && short(retryOf),
          }),
          jobId,
        );
        const before = await ctx.state.get<ProgressRecord>(progressKey(jobId));
        const messages: Record<string, number> = { ...before?.messages };
        let all = true;
        for (const chat_id of await targets(jobId)) {
          try {
            messages[chat_id] = await putProgress(chat_id, messages[chat_id], text);
          } catch (err) {
            all = false;
            ctx.log.warn(`channel-telegram: the progress message of job ${jobId} is not up to date: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        const record: ProgressRecord = { ...before, messages, ended: ended && all };
        if (JSON.stringify(record) !== JSON.stringify(before)) await ctx.state.set(progressKey(jobId), record);
        if (all && (job.status !== 'failed' || record.told)) unsettled.delete(jobId);
      }

      /** Edit the message, or send it when there is none to edit. It never makes a sound. Gives back the id of the message that now shows the text. */
      async function putProgress(chat_id: number, message_id: number | undefined, text: string): Promise<number> {
        if (message_id !== undefined) {
          const key = `${chat_id}:${message_id}`;
          if (showing.get(key) === text) return message_id;
          try {
            // One attempt: a card may be waiting behind it, and the next event or the timer tries again.
            await api.call('editMessageText', { chat_id, message_id, text }, { maxAttempts: 1 });
            showing.set(key, text);
            return message_id;
          } catch (err) {
            if (!(err instanceof TelegramError) || err.code !== 400) throw err;
            if (/not modified/i.test(err.message)) {
              showing.set(key, text);
              return message_id;
            }
            // The person deleted it, or Telegram will not edit it any more: a new one takes over.
            if (!/message to edit not found|can't be edited|MESSAGE_ID_INVALID/i.test(err.message)) throw err;
            showing.delete(key);
          }
        }
        const sent = await api.call<{ message_id: number }>('sendMessage', { chat_id, text, disable_notification: true });
        showing.set(`${chat_id}:${sent.message_id}`, text);
        return sent.message_id;
      }

      /** Jobs whose message is not up to date, or whose failure has not been told, because Telegram or the store could not be reached. */
      const unsettled = new Set<string>();
      /**
       * Finish what was lost: bring up to date each progress message that does not say how its job ended, and tell each failure that was
       * not told. On start for every job with a progress message (one without is from before ADR 0030), then on the timer for `unsettled`.
       */
      async function catchUp(only?: string[]): Promise<void> {
        for (const job of await ctx.jobs.list()) {
          if (only && !only.includes(job.id)) continue;
          const record = await ctx.state.get<ProgressRecord>(progressKey(job.id));
          if (!record && !only) continue;
          if (!record?.ended) refresh(job.id);
          if (job.status === 'failed' && !record?.told) awaitReason(job.id);
        }
      }

      /** A draft that ended at its PR leaves the person something to do, so that is said aloud. Any other good end is not. */
      function sayIfDraft(jobId: string): void {
        later(async () => {
          if (await endedAsDraft(jobId)) sayJob(jobId, `[${short(jobId)}] draft finished: Bulig never merges a draft, so its PR is yours to merge`);
        });
      }

      /** A merge that was already under way when the person cancelled the job: nothing else would say how it came out. */
      function sayIfCancelled(jobId: string, merged: boolean, payload: unknown): void {
        later(async () => {
          if ((await ctx.jobs.get(jobId))?.status !== 'cancelled') return;
          const p = (payload ?? {}) as Record<string, unknown>;
          const what = merged ? `its PR${p.number !== undefined ? ` (#${one(p.number, 20)})` : ''} was merged all the same: the merge had already begun. The change is on the base branch` : `the merge that had already begun failed: ${one(p.reason, 400)}`;
          sayJob(jobId, `[${short(jobId)}] the job was cancelled, but ${what}`);
        });
      }

      /**
       * A job is marked failed first, and the event with the reason follows. That event can be lost, and a pack's plugin may send none
       * (ADR 0021). A failure is never silent, so when no reason comes it is told with what the record has.
       */
      function awaitReason(jobId: string): void {
        if (failureLines.has(jobId)) return tellFailure(jobId);
        if (reasonWaits.has(jobId)) return;
        const timer = setTimeout(() => tellFailure(jobId), options.reasonWaitMs ?? 30_000);
        timer.unref();
        reasonWaits.set(jobId, timer);
      }

      /** The reason of each failure that has not been told yet. Lost on a restart: then the record has to do. */
      const failureLines = new Map<string, string>();
      /** Failures told in this run, for when the mark cannot be written: saving it is tried again, telling it is not. */
      const toldNow = new Set<string>();
      /** Tell a failure, with a sound, once. What makes it once is a mark on record, written after a chat has it, so a lost one is told later. */
      function tellFailure(jobId: string, line?: string): void {
        clearTimeout(reasonWaits.get(jobId));
        reasonWaits.delete(jobId);
        if (line) failureLines.set(jobId, line);
        unsettled.add(jobId);
        later(async () => {
          const record = await ctx.state.get<ProgressRecord>(progressKey(jobId));
          if (!record?.told) {
            const text = shown(failureLines.get(jobId) ?? (await failureOnRecord(jobId)), jobId);
            let reached = toldNow.has(jobId);
            for (const chat_id of reached ? [] : await targets(jobId)) {
              try {
                await api.call('sendMessage', { chat_id, text });
                reached = true;
              } catch (err) {
                ctx.log.warn(`channel-telegram: the failure of job ${jobId} did not reach a chat: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
            if (!reached) return;
            toldNow.add(jobId);
            await ctx.state.set(progressKey(jobId), { messages: {}, ended: false, ...record, told: true } satisfies ProgressRecord);
          }
          failureLines.delete(jobId);
          toldNow.delete(jobId);
          if (record?.ended) unsettled.delete(jobId);
        });
      }

      /** Why a job failed, as far as its record says: the error of the last stage that failed. */
      async function failureOnRecord(jobId: string): Promise<string> {
        const last = (await ctx.jobs.stages(jobId).catch(() => [])).findLast((s) => s.status === 'failed');
        const error = outOf(last).error;
        const why = last && typeof error === 'string' && error ? `: ${plainLine(last.name, 64)} failed: ${one(blankText(error, jobId), 300)}` : ', and no reason was given';
        return `[${short(jobId)}] job failed${why}. Send /history ${short(jobId)} to see where it stopped.`;
      }

      function askForApproval(e: BuligEvent): void {
        const p = (e.payload ?? {}) as Record<string, unknown>;
        const jobId = e.jobId ?? String(p.jobId ?? '');
        const kind = String(p.kind);
        // The buttons name this exact approval stage, so a card left over from an earlier question cannot answer a later one.
        if (typeof p.stageId !== 'string' || p.stageId === '') {
          ctx.log.warn(`channel-telegram: approval.requested for job ${jobId} names no approval stage, so its card has no buttons`);
          return sayJob(jobId, `[${short(jobId)}] approval needed: ${kind}, but the request names no approval stage, so there are no buttons. Use /cancel ${short(jobId)}.`);
        }
        const record: CardRecord = { stageId: p.stageId, payload: p, sent: false };
        later(async () => {
          // Noted before the send, so a card that does not arrive is sent again (issue #85). The pipeline counts the question as
          // asked once this event exists, so nothing else would ever send it again.
          await ctx.state.set(cardKey(jobId), record).catch((err: unknown) => {
            ctx.log.warn(`channel-telegram: could not note the approval card for job ${jobId}, so it will not be sent again if this send fails: ${err instanceof Error ? err.message : String(err)}`);
          });
          if (await deliverCard(jobId, p)) await markSent(jobId, record);
        });
      }

      async function markSent(jobId: string, record: CardRecord): Promise<void> {
        // A newer card (a re-ask under a new stage) may have been noted while this one was on its way. Never mark that one sent.
        const now = await ctx.state.get<CardRecord>(cardKey(jobId)).catch(() => undefined);
        if (now && now.stageId !== record.stageId) return;
        await ctx.state.set(cardKey(jobId), { ...record, sent: true }).catch((err: unknown) => {
          ctx.log.warn(`channel-telegram: the approval card for job ${jobId} arrived, but that could not be noted, so it may be sent once more: ${err instanceof Error ? err.message : String(err)}`);
        });
      }

      /** The full card of a payload that is already blanked: model text in one marked block, what Bulig vouches for after it (ADR 0017 point 4). See card.ts. */
      const fullCard = (jobId: string, p: Record<string, unknown>): string[] =>
        buildCard({ jobShort: short(jobId), kind: String(p.kind), summary: p.summary, scope: p.scope, facts: p.facts, url: p.url, headSha: p.headSha }, MAX_TEXT);
      /** The short card (ADR 0029), which names the repo and the job. A job that cannot be read gets a card without them. */
      const shortCard = async (jobId: string, p: Record<string, unknown>): Promise<string[]> => {
        const job = await ctx.jobs.get(jobId).catch(() => undefined);
        return buildShortCard(
          { jobShort: short(jobId), kind: String(p.kind), alias: job ? aliasOf(job.repo) : '', title: job ? blankText(job.title, jobId) : '', plain: p.plain, safe: p.safe, scope: p.scope, url: p.url, headSha: p.headSha },
          MAX_TEXT,
        );
      };
      const numbered = (pieces: string[]) => (pieces.length > 1 ? pieces.map((piece, i) => `${piece}\n(${i + 1}/${pieces.length})`) : pieces);

      /**
       * Send an approval card to every chat it is meant for. True only if every chat got the card with its buttons. A chat
       * that did not is logged, and the card is sent again later (see resendCards), to every chat.
       */
      async function deliverCard(jobId: string, raw: Record<string, unknown>): Promise<boolean> {
        const p = blankAll(raw, jobId);
        const kind = String(p.kind);
        const stageId = String(p.stageId);
        const button = (text: string, action: string) => ({ text, callback_data: `${action}:${jobId}:${kind}:${stageRef(stageId)}` });
        // A record from before the pipeline sent `safe` gets the full card, which has no Details to offer.
        const brief = Array.isArray(p.safe) && ['plan', 'merge', 'revert'].includes(kind);
        const buttons = {
          reply_markup: {
            inline_keyboard: [[button('✅ Approve', 'ap'), button('❌ Deny', 'dn')], ...(brief ? [[button('Details', 'dt')]] : [])],
          },
        };
        const pieces = numbered(brief ? await shortCard(jobId, p) : fullCard(jobId, p));
        let all = true;
        for (const chat_id of await targets(jobId)) {
          // Every piece but the last goes without buttons. If one fails to send, the buttons are withheld in that chat: a job must not be
          // approvable when the approver could not see what it may change.
          try {
            for (const piece of pieces.slice(0, -1)) await api.call('sendMessage', { chat_id, text: shown(piece, jobId) });
          } catch (err) {
            all = false;
            ctx.log.warn(`channel-telegram: part of the approval card did not send, approval buttons withheld: ${err instanceof Error ? err.message : String(err)}`);
            await api
              .call('sendMessage', { chat_id, text: shown(`[${short(jobId)}] approval needed: ${kind}, but part of the card could not be sent, so there are no buttons yet. It will be sent again.`) })
              .catch(() => undefined);
            continue;
          }
          try {
            await api.call('sendMessage', { chat_id, text: shown(pieces[pieces.length - 1]!, jobId), ...buttons });
          } catch (err) {
            all = false;
            ctx.log.warn(`channel-telegram: the approval card for job ${jobId} did not send, and will be sent again: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        return all;
      }

      /**
       * Send again every approval card that never arrived, for a job still waiting on that same stage. A card for a stage
       * that is closed (answered, or re-asked under a new stage) is left alone: its buttons would be refused anyway.
       */
      async function resendCards(): Promise<void> {
        let waiting: Job[];
        try {
          waiting = await ctx.jobs.list({ status: 'awaiting_approval' });
        } catch (err) {
          ctx.log.warn(`channel-telegram: could not list the jobs waiting on an approval, so no card was sent again: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        for (const job of waiting) {
          try {
            const card = await ctx.state.get<CardRecord>(cardKey(job.id));
            if (!card || card.sent) continue;
            const open = (await ctx.jobs.stages(job.id)).find((s) => s.name.startsWith('approve-') && s.status === 'running');
            if (!open || open.id !== card.stageId) continue;
            ctx.log.info(`channel-telegram: the approval card for job ${job.id} never arrived. Sending it again.`);
            if (await deliverCard(job.id, card.payload)) await markSent(job.id, card);
          } catch (err) {
            ctx.log.warn(`channel-telegram: could not send the approval card for job ${job.id} again: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }

      // One resend in the send queue at a time: a timer tick while one is waiting adds nothing.
      let resendQueued = false;
      function queueResend(): void {
        if (resendQueued) return;
        resendQueued = true;
        later(async () => {
          resendQueued = false;
          await resendCards();
          await resendOffers();
          if (unsettled.size) await catchUp([...unsettled]);
        });
      }
      const resendEvery = cfg.resendCardsEverySec ?? 60;
      if (typeof resendEvery !== 'number' || !Number.isFinite(resendEvery) || resendEvery < 0) {
        throw new Error('channel-telegram: resendCardsEverySec must be a number of seconds, 0 or more (0 turns the timer off).');
      }
      if (resendEvery > 0) {
        const timer = setInterval(queueResend, resendEvery * 1000);
        timer.unref();
        ac.signal.addEventListener('abort', () => clearInterval(timer), { once: true });
      }

      /** Create a job for a chat. The chat is recorded as soon as the job exists, before anything waiting on `creating` can send. */
      async function createFor(chat: number, input: { repo: string; title: string; body?: string }): Promise<Job> {
        const made = ctx.jobs.create(input).then((job) => {
          chatOf.set(job.id, chat);
          return job;
        });
        creating.add(made);
        try {
          return await made;
        } finally {
          creating.delete(made);
        }
      }

      // ----- what you tell Bulig -----

      const now = options.now ?? Date.now;
      /** The jobs this chat may see and act on: the ones it started, and the ones with no recorded chat. Oldest first. */
      const jobsOf = async (chat: number): Promise<Job[]> => {
        const mine: Job[] = [];
        for (const j of await ctx.jobs.list()) if ((await targets(j.id)).includes(chat)) mine.push(j);
        return mine;
      };
      const findJob = async (chat: number, arg: string): Promise<Job | string> => {
        const mine = await jobsOf(chat);
        const exact = mine.filter((j) => j.id === arg);
        const hits = exact.length ? exact : mine.filter((j) => j.id.startsWith(arg));
        if (hits.length === 1) return hits[0]!;
        return hits.length ? `"${one(arg, 40)}" matches ${hits.length} jobs. Send more of the id.` : `No job starts with "${one(arg, 40)}".`;
      };
      /** The repo's short name from the config; the folder name if it is not listed. */
      const aliasOf = (repo: string): string => {
        const hit = Object.entries(repos).find(([, p]) => expandHome(p) === repo);
        return hit ? hit[0] : one(repo.split('/').filter(Boolean).pop() ?? repo, 40);
      };
      const waitingFor = async (job: Job): Promise<string | undefined> => {
        if (job.status !== 'awaiting_approval') return undefined;
        const w = (await ctx.jobs.stages(job.id)).find((s) => s.name.startsWith('approve-') && s.status === 'running');
        return w ? `${w.name.slice(8)} approval` : undefined;
      };
      const jobLine = async (j: Job): Promise<string> => {
        const wait = await waitingFor(j);
        return `${short(j.id)}  ${aliasOf(j.repo)}  ${human(j.status)}  ${ago(now() - Date.parse(j.createdAt))}  ${one(blankText(j.title, j.id), 80)}${wait ? `\n    waiting for your ${wait}` : ''}`;
      };

      function stageLine(s: Stage): string {
        const secs = s.endedAt ? `${((Date.parse(s.endedAt) - Date.parse(s.startedAt)) / 1000).toFixed(0)}s` : '...';
        const out = (s.output && typeof s.output === 'object' ? s.output : {}) as Record<string, unknown>;
        const note = out.interrupted ? ' (interrupted)' : typeof out.verdict === 'string' ? ` ${out.verdict}` : '';
        return `${s.name} #${s.attempt}  ${s.status}  ${secs}${note}`;
      }

      async function handleText(chat: number, text: string, replyTo?: number): Promise<void> {
        if (replyTo !== undefined && !text.trim().startsWith('/')) {
          const asked = await ctx.state.get<WhyRecord>(whyKey(chat, replyTo));
          if (asked) return answerWhy(chat, asked, text);
        }
        const [first = '', ...restLines] = text.trim().split('\n');
        const m = /^\/([a-z]+)(?:@\w+)?(?:\s+(.*))?$/i.exec(first.trim());
        if (!m) return say([chat], 'Send /help to see what I understand.');
        const cmd = m[1]!.toLowerCase();
        const args = (m[2] ?? '').trim();
        switch (cmd) {
          case 'start':
          case 'help':
            return say([chat], HELP);
          case 'dev':
            return startJob(chat, args, restLines.join('\n').trim());
          case 'status':
            return status(chat, args);
          case 'history':
            return history(chat, args);
          case 'cancel':
            return cancel(chat, args);
          case 'retry':
            return retry(chat, args);
          case 'remember':
            return remember(chat, [args, ...restLines].join('\n'));
          case 'forget':
            return forget(chat, args);
          default:
            return say([chat], `I don't know /${cmd}. Send /help.`);
        }
      }

      // ----- a person's notes (ADR 0016 point 3) -----

      const memoryWaitMs = options.memoryWaitMs ?? DEFAULT_MEMORY_WAIT_MS;
      /** Emit a request to the memory plugin and wait for its answer. The text of a note is never logged. */
      function askMemory(chat: number, asked: 'add' | 'remove', type: string, payload: Record<string, unknown>, sent: string, jobId?: string): void {
        const ref = randomUUID();
        const timer = setTimeout(() => {
          if (!memoryWaits.delete(ref)) return;
          say([chat], `${sent}, but no memory plugin answered. Check that "memory" is enabled; the note may not be ${asked === 'add' ? 'saved' : 'removed'}.`);
        }, memoryWaitMs);
        timer.unref();
        memoryWaits.set(ref, { chat, asked, timer });
        try {
          ctx.emit(type, { ...payload, ref }, jobId);
        } catch (err) {
          clearTimeout(timer);
          memoryWaits.delete(ref);
          ctx.log.warn(`channel-telegram: could not send ${type}: ${err instanceof Error ? err.message : String(err)}`);
          say([chat], `${sent.replace(/^Sent/, 'Could not send')}: it did not reach the record.`);
        }
      }

      // A note never fades, so only a person in allowedUserIds may add or remove one. That list is required, and a user not on
      // it, a forward or a bot never gets here: handleUpdate ignores them, as for every command.
      function remember(chat: number, text: string): void {
        const parsed = parseRemember(text, repos);
        if (typeof parsed === 'string') return say([chat], parsed);
        // The memory plugin names a repo's notes the way it names a job's lessons, from the repo path, so the two meet.
        const repo = parsed.alias !== undefined ? expandHome(repos[parsed.alias]!) : undefined;
        askMemory(chat, 'add', 'memory.add.requested', { text: parsed.note, ...(repo !== undefined && { repo }) }, 'Sent the note to memory');
      }

      function forget(chat: number, arg: string): void {
        const id = arg.trim().toLowerCase();
        if (!NOTE_ID.test(id)) return say([chat], 'Usage: /forget <id>, with the id /remember gave.');
        askMemory(chat, 'remove', 'memory.remove.requested', { id }, `Sent /forget ${id} to memory`);
      }

      async function startJob(chat: number, args: string, body: string): Promise<void> {
        const aliases = Object.keys(repos);
        const known = aliases.length ? `Known repos: ${aliases.join(', ')}` : 'No repos are set up. Add them under "repos" in the config.';
        const [alias = '', ...titleWords] = args.split(/\s+/).filter(Boolean);
        if (!alias) return say([chat], `Usage: /dev <repo> <title>\n${known}`);
        const path = Object.hasOwn(repos, alias) ? repos[alias] : undefined;
        if (path === undefined) return say([chat], `I don't know a repo called "${alias}". ${known}`);
        const title = titleWords.join(' ');
        if (!title) return say([chat], `Usage: /dev ${alias} <title>\nPut the issue text on the lines after it.`);
        const repo = expandHome(path);
        if (!existsSync(repo)) return say([chat], `The path for "${alias}" does not exist on this machine: ${repo}`);
        try {
          const job = await createFor(chat, { repo, title, ...(body && { body }) });
          await ctx.state.set(`chat:${job.id}`, chat);
          refresh(job.id); // the progress message is the answer
        } catch (err) {
          say([chat], `Could not start the job: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      async function status(chat: number, arg: string): Promise<void> {
        if (!arg) {
          const jobs = (await jobsOf(chat)).reverse();
          if (jobs.length === 0) return say([chat], 'No jobs yet. Try /dev.');
          const lines = await Promise.all(jobs.slice(0, STATUS_LIMIT).map(jobLine));
          if (jobs.length > STATUS_LIMIT) lines.push(`... and ${jobs.length - STATUS_LIMIT} more`);
          return say([chat], lines.join('\n'));
        }
        const job = await findJob(chat, arg);
        if (typeof job === 'string') return say([chat], job);
        const waiting = await waitingFor(job);
        const lines = [`${short(job.id)}  ${human(job.status)}  ${ago(now() - Date.parse(job.createdAt))}`, one(blankText(job.title, job.id), 200), job.repo];
        if (waiting) lines.push(`Waiting for your ${waiting}.`);
        const eyes = eyesOutcome(blankAll(await ctx.jobs.stages(job.id), job.id));
        if (eyes) lines.push(eyes);
        say([chat], lines.join('\n'));
        // A person who cannot find the card gets it again here, with buttons for the stage that is open now.
        if (waiting) {
          const card = await ctx.state.get<CardRecord>(cardKey(job.id));
          const open = (await ctx.jobs.stages(job.id)).find((s) => s.name.startsWith('approve-') && s.status === 'running');
          if (card && open && open.id === card.stageId) {
            later(async () => {
              if (await deliverCard(job.id, card.payload)) await markSent(job.id, card);
            });
          }
        }
      }

      async function history(chat: number, arg: string): Promise<void> {
        if (!arg) return say([chat], 'Usage: /history <jobId>');
        const job = await findJob(chat, arg);
        if (typeof job === 'string') return say([chat], job);
        const stages = await ctx.jobs.stages(job.id);
        say([chat], [`${short(job.id)}  ${human(job.status)}  ${blankText(job.title, job.id)}`, ...stages.map(stageLine)].join('\n'));
      }

      async function cancel(chat: number, arg: string): Promise<void> {
        let job: Job;
        if (arg) {
          const found = await findJob(chat, arg);
          if (typeof found === 'string') return say([chat], found);
          job = found;
        } else {
          const active = (await jobsOf(chat)).filter((j) => !ENDED.includes(j.status));
          if (active.length === 0) return say([chat], 'No active jobs to cancel.');
          if (active.length > 1) {
            return say([chat], [`${active.length} jobs are active. Send /cancel <jobId> with one of these:`, ...(await Promise.all(active.reverse().map(jobLine)))].join('\n'));
          }
          job = active[0]!;
        }
        if (ENDED.includes(job.status)) return say([chat], `Job ${short(job.id)} is already ${job.status}.`);
        const stages = await ctx.jobs.stages(job.id);
        const waiting = stages.find((s) => s.name.startsWith('approve-') && s.status === 'running');
        // After the merge (ADR 0015) the change is on the base: a cancel only stops the watching, and the job ends done.
        const merged = [...stages].reverse().find((s) => s.name === 'merge')?.status === 'passed';
        if (waiting && !merged) {
          // Same path as pressing Deny, so the pipeline closes the approval stage itself.
          ctx.emit('approval.denied', { jobId: job.id, kind: waiting.name.slice(8), stageId: waiting.id }, job.id);
        } else {
          // Ending a job needs jobs.write, which the pipeline holds and this channel does not. Ask it.
          ctx.emit('cancel.requested', { jobId: job.id }, job.id);
        }
        // Not awaited: the wait must not hold up the next command or tap.
        void reportCancel(chat, job.id, stages).catch((err: unknown) => {
          ctx.log.warn(`channel-telegram: could not say how the cancel of job ${job.id} went: ${err instanceof Error ? err.message : String(err)}`);
        });
      }

      /**
       * Says how the job ended, once it has: the cancel may lose the race with a merge or a failure. Nothing ends it when the plugin that
       * runs it is not loaded (a pack that was switched off). `before` is the job's stages when the cancel was asked, for when they cannot be read again.
       */
      async function reportCancel(chat: number, jobId: string, before: Stage[]): Promise<void> {
        const until = Date.now() + (options.cancelWaitMs ?? 10_000);
        // A read that fails is tried again: it says nothing about the job.
        const endedAs = async () => {
          const status = (await ctx.jobs.get(jobId).catch(() => undefined))?.status;
          return status && ENDED.includes(status) ? status : undefined;
        };
        let ended = await endedAs();
        while (!ended && Date.now() < until && !ac.signal.aborted) {
          await defaultSleep(100, ac.signal);
          ended = await endedAs();
        }
        if (!ended) {
          if (ac.signal.aborted) return; // Bulig is stopping: how it ended is not known, so nothing is claimed
          return say([chat], `Job ${short(jobId)} is still open. I asked for the cancel, but nothing has ended the job yet. If no line saying it ended follows, the plugin that runs it is probably switched off: switch it on, then send /cancel ${short(jobId)} again.`);
        }
        const stages = await ctx.jobs.stages(jobId).catch(() => before);
        const last = (name: string) => [...stages].reverse().find((s) => s.name === name);
        const merge = last('merge')?.status;
        if (merge === 'passed') return say([chat], `Job ${short(jobId)}: stopped watching after the merge. ${revertAfter(last('revert'))} The job ended ${ended}.`);
        if (ended !== 'cancelled') return say([chat], `Job ${short(jobId)} was not cancelled: it ended ${ended} first.`);
        // A merge or a PR the github plugin has already begun is not stopped by a cancel.
        if (merge === 'running') return say([chat], `Job ${short(jobId)} cancelled, but its merge was already asked for and may still go through. Check the PR on GitHub.`);
        // `handover` opens a PR too: a draft with the unfinished work.
        if (last('pr')?.status === 'running' || last('handover')?.status === 'running') return say([chat], `Job ${short(jobId)} cancelled, but its PR was already being opened and may still appear on GitHub. Nothing else starts.`);
        say([chat], `Job ${short(jobId)} cancelled. A stage that is running is being stopped, and nothing else starts.`);
      }

      /** What became of the revert when the watching stopped after a merge. A cancel closes a revert that was under way with `stopped`. */
      function revertAfter(revert: Stage | undefined): string {
        if (revert?.status === 'passed') return 'The change stays merged. A revert PR is open on GitHub, and Bulig never merges it: close it there if you do not want it.';
        const underWay = revert?.status === 'running' || (revert?.output as { stopped?: unknown } | null | undefined)?.stopped === true;
        return underWay
          ? 'The revert was already asked for, so a revert PR may still open on GitHub. Bulig never merges it: close it there if you do not want it.'
          : 'The change stays merged, and nothing is reverted.';
      }

      /** The chat a job came from, which job it retries, and the retries a job has had. A retry of a retry links to the retry, so chains work. The pending mark is cleared last. */
      async function linkRetry(newId: string, oldId: string, chat: number): Promise<void> {
        chatOf.set(newId, chat); // before any await, so news about the new job already goes to this chat
        // The list the guard reads goes first: a crash after any one write below still leaves the job counted as a retry.
        const earlier = (await ctx.state.get<string[]>(`retries:${oldId}`)) ?? [];
        if (!earlier.includes(newId)) await ctx.state.set(`retries:${oldId}`, [...earlier, newId]);
        await ctx.state.set(`retry-of:${newId}`, oldId);
        await ctx.state.set(`chat:${newId}`, chat);
        await ctx.state.set(`retry-pending:${oldId}`, null);
      }

      /**
       * A retry job is created first and linked after, in separate writes, so a crash between them leaves a job nobody
       * links to the one it retries, and a second /retry would start another. Before a retry begins it leaves a
       * `retry-pending` mark. If the mark is still there, look for the job it was about to link: one made since the mark
       * with the same repo, title and text that nothing links yet and no chat has claimed. Link it. No such job means the
       * crash came before the job was created, and the mark is just cleared.
       */
      async function adoptUnlinkedRetry(old: Job): Promise<void> {
        const pending = await ctx.state.get<{ at: string; chat: number } | null>(`retry-pending:${old.id}`);
        // The mark has no expiry. Age cannot tell a crash after the job was created (adopt it) from one before (nothing to adopt),
        // and guessing wrong would start a second job. A job that matches is always taken for the retry, however old the mark.
        if (!pending) return;
        // Not yet linked, or linked part way: linkRetry can be run again for the same job.
        let orphan: Job | undefined;
        for (const j of await ctx.jobs.list()) {
          if (j.id === old.id || j.createdAt < pending.at || j.repo !== old.repo || j.title !== old.title || j.body !== old.body) continue;
          const of = await ctx.state.get(`retry-of:${j.id}`);
          // A chat but no link means it was started with /dev: linkRetry writes the link before the chat.
          if (of === old.id || (of === undefined && (await ctx.state.get(`chat:${j.id}`)) === undefined)) {
            orphan = j;
            break;
          }
        }
        if (orphan) await linkRetry(orphan.id, old.id, pending.chat);
        else await ctx.state.set(`retry-pending:${old.id}`, null);
      }

      async function retry(chat: number, arg: string): Promise<void> {
        if (!arg) return say([chat], 'Usage: /retry <jobId>');
        const old = await findJob(chat, arg);
        if (typeof old === 'string') return say([chat], old);
        if (old.status === 'done') return say([chat], `Job ${short(old.id)} is done, so there is nothing to retry.`);
        if (!ENDED.includes(old.status)) {
          return say([chat], `Job ${short(old.id)} is still ${human(old.status)}. Only a failed or cancelled job can be retried. Use /cancel ${short(old.id)} first if you want to stop it.`);
        }
        try {
          await adoptUnlinkedRetry(old);
        } catch (err) {
          // Cannot tell whether an earlier attempt left a job behind, so do not start another.
          ctx.log.warn(`channel-telegram: could not check an earlier retry of ${old.id}: ${err instanceof Error ? err.message : String(err)}`);
          return say([chat], `Could not check whether job ${short(old.id)} was already retried. Look at /status, then send /retry ${short(old.id)} again.`);
        }
        // One live retry per job. An earlier retry that ended failed or cancelled does not count, so a retry can be tried again.
        const earlier = (await Promise.all(((await ctx.state.get<string[]>(`retries:${old.id}`)) ?? []).map((id) => ctx.jobs.get(id)))).filter((j): j is Job => !!j);
        const blocking = earlier.reverse().find((j) => j.status !== 'failed' && j.status !== 'cancelled');
        if (blocking) return say([chat], `Job ${short(blocking.id)} already retried this one and is ${human(blocking.status)}. Use /status ${short(blocking.id)}.`);
        if (!existsSync(old.repo)) return say([chat], `The repo for job ${short(old.id)} is not on this machine any more: ${one(blankText(old.repo, old.id), 200)}`);
        try {
          // Written before the job exists, so a crash between creating it and saving its link can be found and healed (see adoptUnlinkedRetry).
          await ctx.state.set(`retry-pending:${old.id}`, { at: new Date().toISOString(), chat });
          // A new job: it plans again and asks for its own plan approval. Nothing of the old job's approvals or scope is carried over.
          let job: Job;
          try {
            job = await createFor(chat, { repo: old.repo, title: old.title, ...(old.body && { body: old.body }) });
          } catch (err) {
            // The create itself failed and was handled: no job exists, so the mark must not outlive this attempt.
            try {
              await ctx.state.set(`retry-pending:${old.id}`, null);
            } catch {
              // The mark stays; the next /retry finds no matching job and clears it (adoptUnlinkedRetry).
            }
            throw err;
          }
          await linkRetry(job.id, old.id, chat);
          refresh(job.id); // the progress message is the answer, and names the job it retries
        } catch (err) {
          say([chat], `Could not start the job: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // The stage part is optional only so that a card sent before stage ids existed is recognised and told it has expired.
      const CALLBACK = /^(ap|dn|dt):([0-9a-f-]{36}):(plan|merge|revert)(?::([0-9A-Za-z_-]{12}))?$/;
      /** The buttons under the reviewer's words. One offer per job, so the job names it. */
      const KEEP_OR_SKIP = /^(kp|sk):([0-9a-f-]{36})$/;

      async function handleButton(q: NonNullable<Update['callback_query']>): Promise<void> {
        const msg = q.message;
        if (!msg || !allowed.includes(msg.chat.id)) return;
        const m = CALLBACK.exec(q.data ?? '');
        const reply = (text: string) => api.call('answerCallbackQuery', { callback_query_id: q.id, text }).catch(() => undefined);
        // A bot is never a person on the list, even if its id was put there (ADR 0017 point 7).
        const fromBot = q.from?.is_bot === true;
        if (fromBot || !userAllowed(q.from?.id)) {
          ctx.log.warn(
            fromBot
              ? `channel-telegram: refused a button press from a bot (user ${q.from?.id ?? 'unknown'})`
              : `channel-telegram: refused a button press from user ${q.from?.id ?? 'unknown'}, who is not in allowedUserIds`,
          );
          await api
            .call('answerCallbackQuery', { callback_query_id: q.id, text: 'You are not allowed to approve or deny.', show_alert: true })
            .catch(() => undefined);
          return;
        }
        const edit = (note: string) =>
          api.call('editMessageText', {
            chat_id: msg.chat.id,
            message_id: msg.message_id,
            text: shown(`${msg.text ?? ''}\n\n${note}`),
            reply_markup: { inline_keyboard: [] },
          });
        const who = q.from?.username ? `@${q.from.username}` : (q.from?.first_name ?? 'you');
        const [, answer, offered] = KEEP_OR_SKIP.exec(q.data ?? '') ?? [];
        if (answer && offered) {
          const record = await ctx.state.get<OfferRecord>(`${OFFER}${offered}`);
          const job = await ctx.jobs.get(offered);
          if (!record || record.answered || !job) {
            await reply('This was already answered.');
            await edit('Already answered.').catch(() => undefined);
            return;
          }
          // Asked before it is marked: a stop in between lets the person tap again, and memory keeps the same words once.
          if (answer === 'kp') askMemory(msg.chat.id, 'add', 'memory.add.requested', { text: record.text, type: 'fact', repo: job.repo, from: 'review' }, 'Sent the note to memory', offered);
          await ctx.state.set(`${OFFER}${offered}`, { text: '', sent: true, answered: true } satisfies OfferRecord);
          await reply(answer === 'kp' ? 'Keeping it' : 'Skipped');
          await edit(answer === 'kp' ? `Keep tapped by ${who}.` : `Skipped by ${who}. Nothing was saved.`);
          return;
        }
        if (!m) return void (await reply('Unknown button.'));
        const [, action, jobId, kind, ref] = m as unknown as [string, 'ap' | 'dn' | 'dt', string, string, string | undefined];
        if (action === 'dt') {
          // Details only reads (ADR 0029): the full card of the record kept for this stage, without buttons. It emits nothing, and
          // leaves the card and its buttons as they are.
          const card = await ctx.state.get<CardRecord>(cardKey(jobId));
          if (!card || ref === undefined || stageRef(card.stageId) !== ref || String(card.payload.kind) !== kind) {
            await reply('The details are no longer kept.');
            return;
          }
          await reply('Details below.');
          later(async () => {
            for (const piece of numbered(fullCard(jobId, blankAll(card.payload, jobId)))) await api.call('sendMessage', { chat_id: msg.chat.id, text: shown(piece, jobId) });
          });
          return;
        }

        const job = await ctx.jobs.get(jobId);
        const open = job?.status === 'awaiting_approval' ? (await ctx.jobs.stages(jobId)).find((s) => s.name === `approve-${kind}` && s.status === 'running') : undefined;
        // The card must name the stage that is open now. A card from an earlier question of the same kind, or from before
        // stage ids, names another stage or none, and has expired. The pipeline makes the same check and ignores it too.
        const waiting = open !== undefined && ref !== undefined && stageRef(open.id) === ref;
        if (!waiting) {
          await reply('That approval is no longer open.');
          await edit('Expired: the job is not waiting for this any more.').catch(() => undefined);
          return;
        }
        if (action === 'ap') {
          // A Deny tapped right after this one does not count, so it must not be asked about.
          if (!denied.has(open.id)) denied.set(open.id, { chat: msg.chat.id, kind, asked: true });
          ctx.emit('approval.granted', { jobId, kind, stageId: open.id }, jobId);
          await reply('Approved');
          await edit(`Approved by ${who}`);
        } else {
          // Kept before the emit, so the question for the reason finds it. A second tap on the same card asks nothing more.
          if (!denied.has(open.id)) denied.set(open.id, { chat: msg.chat.id, kind, asked: false });
          ctx.emit('approval.denied', { jobId, kind, stageId: open.id }, jobId);
          await reply('Denied');
          await edit(`Denied by ${who}`);
        }
      }

      async function handleUpdate(u: Update): Promise<void> {
        if (u.callback_query) return handleButton(u.callback_query);
        const msg = u.message;
        if (!msg?.text) return;
        if (!allowed.includes(msg.chat.id)) {
          ctx.log.warn(`channel-telegram: ignored a message from chat ${msg.chat.id}, which is not in allowedChatIds`);
          return;
        }
        // Before the user check, so the log says why: a forward from an allowed user is still someone else's words.
        const why = notACommand(msg);
        if (why) {
          ctx.log.warn(`channel-telegram: ignored ${why}; forwards, bots and messages sent as a chat are never commands. Paste the text instead.`);
          return;
        }
        if (!userAllowed(msg.from?.id)) {
          ctx.log.warn(`channel-telegram: ignored a message from user ${msg.from?.id ?? 'unknown'}, who is not in allowedUserIds`);
          return;
        }
        await handleText(msg.chat.id, msg.text, msg.reply_to_message?.message_id);
      }

      // ----- the poll loop -----

      async function poll(): Promise<void> {
        const wait = cfg.pollTimeoutSec ?? 30;
        while (!ac.signal.aborted) {
          let updates: Update[];
          try {
            const offset = await ctx.state.get<number>('offset');
            updates = await pollApi.call<Update[]>(
              'getUpdates',
              { timeout: wait, allowed_updates: ['message', 'callback_query'], ...(offset !== undefined && { offset }) },
              { maxAttempts: Infinity, timeoutMs: (wait + 15) * 1000 },
            );
          } catch (err) {
            if (ac.signal.aborted) return;
            ctx.log.error(`channel-telegram: stopped polling: ${err instanceof Error ? err.message : String(err)}`);
            if (err instanceof TelegramError && err.code === 401) ctx.log.error('channel-telegram: Telegram rejected the token. Check it.');
            return;
          }
          for (const u of updates) {
            // Stopping: what is left was not taken, so Telegram gives it again after the restart.
            if (ac.signal.aborted) return;
            // Remember the position first. A crash mid-command skips that command rather than running it twice.
            await ctx.state.set('offset', u.update_id + 1);
            try {
              await handleUpdate(u);
            } catch (err) {
              ctx.log.error(`channel-telegram: could not handle update ${u.update_id}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
        }
      }

      // ----- the host control socket (issue #104): resend a card, or deny; never approve -----

      async function control(req: ControlRequest): Promise<ControlReply> {
        ctx.log.info(`channel-telegram: host control request: ${req.action} for job ${req.jobId}`);
        const job = await ctx.jobs.get(req.jobId);
        if (!job) return { ok: false, message: `there is no job ${req.jobId}` };
        const open = job.status === 'awaiting_approval' ? (await ctx.jobs.stages(job.id)).find((s) => s.name.startsWith('approve-') && s.status === 'running') : undefined;
        if (!open) return { ok: false, message: `job ${job.id} is ${human(job.status)}, not waiting for an approval` };
        const kind = open.name.slice('approve-'.length);
        if (req.action === 'deny') {
          // The same check as the Deny button and `bulig deny`: the request must name the stage that is open now.
          if (req.stageId !== open.id) {
            return { ok: false, message: `stage ${req.stageId ?? '(none)'} is not the open question, so it has expired. Job ${job.id} is waiting for the ${kind} approval, stage ${open.id}` };
          }
          await ctx.emitCommitted('approval.denied', { jobId: job.id, kind, stageId: open.id, via: 'host' }, job.id);
          ctx.log.info(`channel-telegram: denied the ${kind} approval of job ${job.id} (stage ${open.id}) on a request from the host`);
          // A denied revert keeps the change, which is already merged: the job ends done, not cancelled (ADR 0015).
          if (kind === 'revert') {
            sayJob(job.id, `[${short(job.id)}] revert approval denied from the host. The change is kept and the job ends done.`);
            return { ok: true, message: `denied the revert approval of job ${job.id}; the change is kept and the job ends done` };
          }
          sayJob(job.id, `[${short(job.id)}] ${kind} approval denied from the host, so the job is cancelled.`);
          return { ok: true, message: `denied the ${kind} approval of job ${job.id}; the pipeline cancels the job` };
        }
        const card = await ctx.state.get<CardRecord>(cardKey(job.id));
        if (!card || card.stageId !== open.id) {
          return { ok: false, message: `no card was noted for the open ${kind} approval of job ${job.id}, so there is nothing to send again` };
        }
        // In the send queue like every other send, so it never overtakes or interleaves with one. Sent even when it was marked
        // sent before: the person asking saw it never arrive, or lost it.
        const sent = new Promise<boolean>((resolve) =>
          later(async () => {
            try {
              const ok = await deliverCard(job.id, card.payload);
              if (ok) await markSent(job.id, card);
              resolve(ok);
            } catch {
              resolve(false);
            }
          }),
        );
        // Other sends may be ahead of it (or Telegram is slow). Answer within REPLY_WAIT_MS either way; the card still goes out.
        const delivered = await Promise.race([sent, new Promise<'queued'>((resolve) => setTimeout(() => resolve('queued'), REPLY_WAIT_MS).unref())]);
        if (delivered === 'queued') return { ok: true, message: `the ${kind} approval card for job ${job.id} is queued behind other messages and goes out when they are sent` };
        return delivered
          ? { ok: true, message: `sent the ${kind} approval card for job ${job.id} again` }
          : { ok: false, message: `the ${kind} approval card for job ${job.id} did not reach every chat; it will be sent again by the resend timer` };
      }

      if (cfg.controlSocket !== undefined) {
        if (typeof cfg.controlSocket !== 'string' || cfg.controlSocket.trim() === '') throw new Error('channel-telegram: controlSocket must be a path, or be left out.');
        const path = expandHome(cfg.controlSocket.trim());
        controlServer = await startControlSocket(path, control, (m) => ctx.log.warn(`channel-telegram: ${m}`));
        controlPath = path;
        ctx.log.info(`channel-telegram: host control socket at ${path} (resend and deny only)`);
      }

      loop = poll();
    },

    async stop() {
      for (const w of memoryWaits.values()) clearTimeout(w.timer);
      memoryWaits.clear();
      for (const t of reasonWaits.values()) clearTimeout(t);
      reasonWaits.clear();
      await stopControlSocket(controlServer, controlPath);
      controlServer = undefined;
      ac.abort();
      await drain();
      sendAc.abort();
      await loop;
    },
  });
}

export default createTelegramChannel();
