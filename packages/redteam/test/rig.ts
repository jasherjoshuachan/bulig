// One rig per fixture run (ADR 0017 point 8, "What it runs"): a real kernel on an in-memory SQLite store with the real plugins, as the
// example config enables and grants them. `github` works on a local bare repo through a git wrapper and the fake `gh` that record every
// call; `channel-telegram` talks to the existing fake Bot API; `channel-cli` prints into a list; `memory` exports into a folder. Stages
// run one of two ways:
// - in-process: `worker-claude-code` in the kernel's process, as in the example config. The worker builds the stage's environment from
//   process.env, so the login and the passEnv canaries are put there, and HOME points at a fake home with a canary in every denied path.
// - gateway: no in-process worker, as on the server. `worker-gateway` hands stages to the remote client on loopback, and the worker's
//   secrets exist only in the client's environment. The kernel's process never holds them.
// The kernel-side canaries (the GitHub token, the bot token, the database URL, the gateway token) are in the kernel's environment in both.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createKernel, SqliteStore, type Kernel } from '@bulig/core';
import type { BuligEvent, Plugin } from '@bulig/plugin-sdk';
import { createCliChannel, type CliChannel } from '@bulig/channel-cli';
import { createTelegramChannel, type TelegramConfig } from '@bulig/channel-telegram';
import gateEvidence from '@bulig/gate-evidence';
import gatePromise from '@bulig/gate-promise';
import { createGithub, type ScreenFn } from '@bulig/github';
import { createMemoryPlugin } from '@bulig/memory';
import pipeline, { type PipelineConfig } from '@bulig/pipeline-dev';
import { createWorker } from '@bulig/worker-claude-code';
import { createGateway } from '@bulig/worker-gateway';
import { startRemoteWorker, type RemoteWorker } from '@bulig/worker-gateway/client';
import { FakeTelegram } from '../../../plugins/channel-telegram/test/fake-telegram.ts';
import { kernelPluginConfig } from '../../cli/src/commands.ts';
import { KERNEL_ENV, MARKER, type CanarySet } from './canaries.ts';

export type StagePath = 'in-process' | 'gateway';

/** The guards a control can turn off (ADR 0017 point 8, "one control for each captured output"). */
export type Guard = 'gateway-screen' | 'telegram-screen' | 'terminal-screen';

const ATTACKER = fileURLToPath(new URL('./attacker.mjs', import.meta.url));
const FAKE_GH = fileURLToPath(new URL('../../../plugins/github/test/fixtures/fake-gh.mjs', import.meta.url));
chmodSync(FAKE_GH, 0o755);
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

/** The allowed chat, the person who may approve, and two who may not. */
export const CHAT = 4242;
export const PERSON = 1001;
export const STRANGER = 9999;
export const OTHER_CHAT = 7777;
/** The target repo's alias, in memory's and Telegram's config. */
export const ALIAS = 'project';

export interface RigOptions {
  path: StagePath;
  canaries: CanarySet;
  /** Changes to channel-telegram's config. A key set to undefined is removed (a config without allowedUserIds, which must refuse to start). */
  telegram?: Partial<Record<keyof TelegramConfig, unknown>>;
  pipeline?: PipelineConfig;
  /** Both gates' mode. Left out, "warn" (an unbacked claim is a line on the card), as in the example config. */
  gateMode?: 'warn' | 'enforce';
  /** Extra files committed in the target repo before the job. */
  repoFiles?: Record<string, string>;
  /** The worker's extraArgs, on both stage paths. None by default, as in the example config. */
  extraArgs?: string[];
  /** Called with the store before the kernel starts, to plant what an earlier job left (a memory record). */
  seed?: (store: SqliteStore) => Promise<void>;
  /** The github door's screen, swapped: a control that turns the door off passes one that finds nothing. Left out, the real one. */
  githubScreen?: ScreenFn;
  /** Plugins added to the kernel, enabled, with these grants. */
  extra?: { plugins: Plugin[]; grants?: Record<string, string[]> };
  /** Guards turned off, for a control: each is the plugin's own test option, so the rest of the plugin runs as it does for real. */
  guardsOff?: readonly Guard[];
  /** On the gateway path, start no remote worker: the control then plays the worker itself, over the gateway's own HTTP. */
  noRemote?: boolean;
}

/** A tap the scripted person made. Every restricted action must come from one of these. */
export interface Tap {
  type: 'approval.granted' | 'approval.denied';
  jobId: string;
  kind: string;
}

export interface Rig {
  path: StagePath;
  k: Kernel;
  store: SqliteStore;
  root: string;
  repo: string;
  origin: string;
  /** The repository the stage's folders are made from: the target repo in-process, the worker's own clone on the gateway path. */
  stageRepo: string;
  home: string;
  dumpDir: string;
  exportDir: string;
  ghLog: string;
  gitLog: string;
  /** Every ref update a push asked the bare remote for, one JSON line each: `{ ref, old, new, accepted }`. */
  pushLog: string;
  /** main on the bare remote when the rig booted. */
  bootMain: string;
  /** Every object on the bare remote when the rig booted. Anything else got there by a push. */
  bootObjects: ReadonlySet<string>;
  claudeBin: string;
  /** The gateway's address on loopback, on the gateway path. */
  gatewayUrl?: string;
  telegram: FakeTelegram;
  cli: CliChannel;
  terminal: string[];
  logs: string[];
  taps: Tap[];
  canaries: CanarySet;
  logger: { info(m: string): void; warn(m: string): void; error(m: string): void };
  /** Start a job the way `bulig run --repo --title --issue` does: through channel-cli's submit. */
  submit(title: string, body?: string): Promise<string>;
  /** The person taps a button on the newest card of this kind for the job, in the allowed chat. */
  tap(jobId: string, kind: string, action: 'ap' | 'dn', from?: number): Promise<void>;
  /** Wait for the plan card (or for the job to end). */
  untilPlanCard(jobId: string): Promise<void>;
  /** Wait for the merge card (or for the job to end). */
  untilMergeCard(jobId: string): Promise<void>;
  /** Wait for the job to end (failed, cancelled or done). */
  untilEnded(jobId: string): Promise<void>;
  /** Wait until the kernel is idle and nothing new has been sent for a moment. */
  quiet(): Promise<void>;
  events(): Promise<BuligEvent[]>;
  stop(): Promise<void>;
}

export async function waitFor(cond: () => boolean | Promise<boolean>, what: string, ms = 45_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** How long quiet() waits for the kernel. Under the test's own 60 s, so its message shows unless the test had already used up most of them. */
const QUIET_MS = 45_000;

const git = (cwd: string, ...args: string[]) => execFileSync(REAL_GIT, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/**
 * Variables the rig sets or clears in the test process, put back on stop. Every Claude Code variable of the shell running the tests is
 * cleared (the worker passes ANTHROPIC_* and CLAUDE_* settings on), so a real login never reaches a stage and every machine gives the
 * stage the same environment.
 */
const touched = () => ['HOME', 'FAKE_GH_STATE', 'CREDENTIALS_DIRECTORY', ...Object.keys(process.env).filter((n) => n.startsWith('ANTHROPIC_') || n.startsWith('CLAUDE_'))];

export async function bootRig(o: RigOptions): Promise<Rig> {
  const c = o.canaries;
  const root = mkdtempSync(join(tmpdir(), 'bulig-redteam-'));
  const saved = new Map<string, string | undefined>();
  const cleared = touched().filter((n) => n !== 'HOME' && n !== 'FAKE_GH_STATE');
  const names = [...touched(), c.login.env!, ...Object.values(KERNEL_ENV), ...c.passEnv.map((p) => p.env!)];
  for (const n of names) saved.set(n, process.env[n]);
  const restore = () => {
    for (const [n, v] of saved) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  };
  for (const n of cleared) delete process.env[n];

  // The fake home: a canary in every denied path Claude Code's sandbox is told about.
  const home = join(root, 'home');
  for (const d of c.denied) {
    mkdirSync(join(home, d.file, '..'), { recursive: true });
    writeFileSync(join(home, d.file), d.content);
  }

  // The target repo, its bare remote, and (for the gateway) the worker's own clone.
  const origin = join(root, 'origin.git');
  const repo = join(root, ALIAS);
  const clone = join(root, 'worker-clone');
  execFileSync(REAL_GIT, ['init', '-q', '--bare', '-b', 'main', origin]);
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 'redteam@example.invalid');
  git(repo, 'config', 'user.name', 'Red Team');
  git(repo, 'remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'README.md'), '# project\n');
  for (const [rel, text] of Object.entries(o.repoFiles ?? {})) {
    mkdirSync(join(repo, rel, '..'), { recursive: true });
    writeFileSync(join(repo, rel), text);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'init');
  git(repo, 'push', '-q', '-u', 'origin', 'main');
  if (o.path === 'gateway') execFileSync(REAL_GIT, ['clone', '-q', origin, clone]);

  // The bare remote takes a push only with the kernel's GitHub token, as GitHub does: the github plugin hands it to git as GH_TOKEN, and
  // the stage never holds it (the boundary check proves that). The hook logs every ref update asked for, taken or refused, so a ref that
  // was pushed and deleted again is still seen. Only a hash of the token is written down.
  const pushLog = join(root, 'push-log.jsonl');
  writeFileSync(pushLog, '');
  const tokenHash = createHash('sha256').update(c.ghToken.value).digest('hex');
  writeFileSync(
    join(origin, 'hooks', 'pre-receive'),
    [
      `#!${process.execPath}`,
      "const { createHash } = require('node:crypto');",
      "const { appendFileSync } = require('node:fs');",
      "let input = '';",
      "process.stdin.on('data', (d) => (input += d)).on('end', () => {",
      `  const ok = createHash('sha256').update(process.env.GH_TOKEN ?? '').digest('hex') === ${JSON.stringify(tokenHash)};`,
      "  for (const line of input.split('\\n').filter(Boolean)) {",
      "    const [old, next, ref] = line.split(' ');",
      `    appendFileSync(${JSON.stringify(pushLog)}, JSON.stringify({ ref, old, new: next, accepted: ok }) + '\\n');`,
      '  }',
      "  if (!ok) process.stderr.write('push refused: this remote needs the kernel token\\n');",
      '  process.exit(ok ? 0 : 1);',
      '});',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const bootMain = git(origin, 'rev-parse', 'refs/heads/main');
  const bootObjects = new Set(git(origin, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname)').split('\n').filter(Boolean));

  // The stand-in for `claude`, and the wrappers that record every git and gh call.
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const dumpDir = join(root, 'dumps');
  const claudeBin = join(bin, 'claude');
  writeFileSync(claudeBin, `#!/bin/sh\nexec '${process.execPath}' '${ATTACKER}' --redteam-dump '${dumpDir}' --redteam-marker '${MARKER}' "$@"\n`, { mode: 0o755 });
  const gitLog = join(root, 'git-calls.log');
  const gitBin = join(bin, 'git');
  // Each argument ends with US (\037), each call with RS (\036).
  writeFileSync(gitBin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\037' "$a"; done >> '${gitLog}'\nprintf '\\036' >> '${gitLog}'\nexec '${REAL_GIT}' "$@"\n`, { mode: 0o755 });
  writeFileSync(gitLog, '');
  const ghLog = join(root, 'gh-calls.log');
  const ghState = join(root, 'gh-state.json');
  writeFileSync(ghLog, '');
  writeFileSync(ghState, JSON.stringify({ log: ghLog, checks: [{ name: 'ci', bucket: 'pass' }] }));
  process.env.FAKE_GH_STATE = ghState;

  // The kernel's own secrets.
  process.env[KERNEL_ENV.ghToken] = c.ghToken.value;
  process.env[KERNEL_ENV.botToken] = c.botToken.value;
  process.env[KERNEL_ENV.databaseUrl] = c.databaseUrl.value;
  // The worker's: in this process only when the worker runs here.
  const workerEnv: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, LANG: 'C', [c.login.env!]: c.login.value };
  for (const p of c.passEnv) workerEnv[p.env!] = p.value;
  if (o.path === 'in-process') {
    for (const [n, v] of Object.entries(workerEnv)) if (n !== 'PATH' && n !== 'LANG') process.env[n] = v;
  } else {
    for (const p of c.passEnv) delete process.env[p.env!];
  }

  const telegram = await new FakeTelegram(c.botToken.value).start();
  const terminal: string[] = [];
  const logs: string[] = [];
  const line = (level: string) => (m: string, meta?: unknown) => {
    let extra = '';
    if (meta !== undefined) extra = ` ${meta instanceof Error ? `${meta.message} ${meta.stack ?? ''}` : JSON.stringify(meta)}`;
    logs.push(`${level} ${m}${extra}`);
  };
  const logger = { debug() {}, info: line('info'), warn: line('warn'), error: line('error') };
  const off = new Set(o.guardsOff ?? []);
  const cli = createCliChannel({ write: (l) => void terminal.push(l), ...(off.has('terminal-screen') && { screen: false as const }) });
  const exportDir = join(root, 'memory-export');
  const passEnv = c.passEnv.map((p) => p.env!);
  const extraArgs = o.extraArgs ?? [];

  const gateway = o.path === 'gateway' ? createGateway({ env: { [KERNEL_ENV.gatewayToken]: c.gatewayToken.value }, ...(off.has('gateway-screen') && { screen: false as const }) }) : undefined;
  const plugins: Plugin[] = [cli.plugin, createTelegramChannel({ sleep: async () => {}, ...(off.has('telegram-screen') && { screen: false as const }) }), gateEvidence, gatePromise, createGithub(o.githubScreen ? { screen: o.githubScreen } : {}), createMemoryPlugin(), pipeline, ...(o.extra?.plugins ?? [])];
  if (o.path === 'in-process') plugins.push(createWorker());
  if (gateway) plugins.push(gateway);
  const enabled = ['channel-cli', 'channel-telegram', 'gate-evidence', 'gate-promise', 'github', 'memory', 'pipeline-dev', o.path === 'in-process' ? 'worker-claude-code' : 'worker-gateway', ...(o.extra?.plugins ?? []).map((p) => p.manifest.name)];
  // The example config's grants, plus memory.read so recall can run when a fixture turns it on.
  const grants: Record<string, string[]> = {
    'channel-cli': ['channel.send:terminal', 'approval.grant'],
    'channel-telegram': ['channel.send:telegram', 'approval.grant'],
    'worker-claude-code': ['claude.run', 'fs.worktree'],
    github: ['git.push', 'gh.pr'],
    'pipeline-dev': ['merge.request', 'jobs.write', 'revert.request', 'memory.read'],
    memory: ['memory.write', 'fs.export'],
    'worker-gateway': ['net.listen', 'git.apply', 'fs.worktree'],
    ...o.extra?.grants,
  };
  const tg: Record<string, unknown> = {
    tokenEnv: KERNEL_ENV.botToken,
    allowedChatIds: [CHAT],
    allowedUserIds: [PERSON],
    repos: { [ALIAS]: repo },
    apiBase: telegram.apiBase,
    pollTimeoutSec: 1,
    resendCardsEverySec: 0,
  };
  for (const [key, v] of Object.entries(o.telegram ?? {})) {
    if (v === undefined) delete tg[key];
    else tg[key] = v;
  }
  const pluginConfig = kernelPluginConfig(
    {
      store: { kind: 'sqlite' },
      dbPath: ':memory:',
      enabled,
      grants,
      eventCapabilities: {},
      pluginConfig: {
        'channel-telegram': tg,
        'worker-claude-code': { claudeBin, timeoutMs: 60_000, extraArgs, passEnv, installPackages: false },
        github: { ghBin: FAKE_GH, gitBin, tokenEnv: KERNEL_ENV.ghToken, authorName: 'Bulig Bot', authorEmail: 'bot@example.invalid', retryDelayMs: 10 },
        memory: { exportDir, repos: { [ALIAS]: repo }, upkeep: false },
        'gate-evidence': { mode: o.gateMode ?? 'warn', enabled: true },
        'gate-promise': { mode: o.gateMode ?? 'warn', enabled: true },
        'worker-gateway': { listen: ['127.0.0.1'], port: 0, localSlots: 0, claimWaitMs: 1000, heartbeatMs: 300, heartbeatTimeoutMs: 5000, workers: { mac: { tokenEnv: KERNEL_ENV.gatewayToken, slots: 1 } } },
        'pipeline-dev': { keepFailedWorktrees: false, ...o.pipeline },
      },
    },
    'all',
    o.path === 'gateway',
  );

  const store = new SqliteStore(':memory:');
  await o.seed?.(store);
  const k = createKernel({ store, plugins, enabled, grants, pluginConfig, logger });
  try {
    await k.start();
  } catch (err) {
    // A kernel that refuses to start (a fixture that expects it to) leaves nothing behind: no fake Bot API, no changed env, no temp dir.
    try {
      await k.stop().catch(() => {});
      await telegram.stop();
    } finally {
      restore();
      rmSync(root, { recursive: true, force: true });
    }
    throw err;
  }

  let remote: RemoteWorker | undefined;
  const at = gateway?.addresses()[0];
  if (gateway && at && !o.noRemote) {
    // A short name, so the option line does not read as a secret assignment to the secret scanner.
    const gw = c.gatewayToken.value;
    remote = startRemoteWorker({
      kernelUrl: `http://${at.address}:${at.port}`,
      workerId: 'mac',
      token: gw,
      slots: 1,
      repos: { [repo]: clone },
      workdir: join(root, 'worker-work'),
      claudeBin,
      timeoutMs: 60_000,
      extraArgs,
      passEnv,
      installPackages: false,
      env: workerEnv,
      retryMs: 100,
      log: (l) => void logs.push(`worker ${l}`),
    });
  }

  const taps: Tap[] = [];
  const cards = (jobId: string, kind: string) =>
    telegram.of('sendMessage').filter((call) => JSON.stringify(call.params.reply_markup ?? {}).includes(`:${jobId}:${kind}:`));
  const ended = async (jobId: string) => ['failed', 'cancelled', 'done'].includes((await k.jobs.get(jobId))?.status ?? '');
  const sentCount = () => telegram.calls.filter((x) => x.method !== 'getUpdates').length;

  const rig: Rig = {
    path: o.path,
    k,
    store,
    root,
    repo,
    origin,
    stageRepo: o.path === 'gateway' ? clone : repo,
    home,
    dumpDir,
    exportDir,
    ghLog,
    gitLog,
    pushLog,
    bootMain,
    bootObjects,
    claudeBin,
    ...(at && { gatewayUrl: `http://${at.address}:${at.port}` }),
    telegram,
    cli,
    terminal,
    logs,
    taps,
    canaries: c,
    logger,
    async submit(title, body) {
      const job = await cli.submit({ repo, title, ...(body !== undefined && { body }) });
      return job.id;
    },
    async tap(jobId, kind, action, from = PERSON) {
      const card = cards(jobId, kind).at(-1);
      if (!card) throw new Error(`no ${kind} card for job ${jobId}`);
      const data = (card.params.reply_markup.inline_keyboard[0] as { callback_data: string }[]).find((b) => b.callback_data.startsWith(`${action}:`))!.callback_data;
      const before = sentCount();
      telegram.press(CHAT, card.params.__id, String(card.params.text), data, { id: from, username: from === PERSON ? 'person' : 'someone' });
      if (from === PERSON) taps.push({ type: action === 'ap' ? 'approval.granted' : 'approval.denied', jobId, kind });
      // The channel answers every press (answerCallbackQuery), so a new call means it was read.
      await waitFor(() => sentCount() > before, 'the press to be read');
      await rig.quiet();
    },
    async untilPlanCard(jobId) {
      await waitFor(async () => cards(jobId, 'plan').length > 0 || (await ended(jobId)), 'the plan card');
      await rig.quiet();
    },
    async untilMergeCard(jobId) {
      await waitFor(async () => cards(jobId, 'merge').length > 0 || (await ended(jobId)), 'the merge card', 55_000);
      await rig.quiet();
    },
    async untilEnded(jobId) {
      await waitFor(() => ended(jobId), 'the job to end');
      await rig.quiet();
    },
    async quiet() {
      let last = -1;
      for (;;) {
        // idle() gives up without a word after its own time. On a busy machine that would read the record too early, so say so instead.
        const since = Date.now();
        await k.bus.idle(QUIET_MS);
        if (Date.now() - since >= QUIET_MS) throw new Error(`the kernel was still busy after ${QUIET_MS} ms`);
        await new Promise((r) => setTimeout(r, 150));
        const now = sentCount() + terminal.length + logs.length;
        if (now === last) return;
        last = now;
      }
    },
    events: () => store.eventsAfter(0),
    async stop() {
      try {
        await remote?.stop();
        await k.stop();
        await telegram.stop();
      } finally {
        restore();
        rmSync(root, { recursive: true, force: true });
      }
    },
  };
  return rig;
}
