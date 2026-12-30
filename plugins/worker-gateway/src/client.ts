import type { ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { blankTokens, refusalError, screenLine, UNCHECKED_NOTE } from '@bulig/secret-scan';
import type { GitPin } from '@bulig/git';
import {
  buildArgs,
  buildClaudeEnv,
  droppedSourcesWarning,
  DEFAULT_TIMEOUT_MS,
  gitPinAfterRun,
  gitPinBeforeRun,
  heldSecrets,
  installPackages,
  newRunToken,
  repoFactsOf,
  run,
  screenRun,
  stageStart,
  terminate,
  withInstallNote,
  withTimeNote,
  type ScreenFn,
  type StageRequest,
  type StageStart,
} from '@bulig/worker-claude-code';
import { isLoopbackOrTailnet } from './address.ts';
import { CLIENT_CLAIM_TIMEOUT_MS } from './config.ts';
import { CLAIM_PATH, HEARTBEAT_PATH, RESULT_PATH, type Assignment, type ClaimRequest, type HeartbeatRequest, type ResultRequest } from './protocol.ts';
import { collectChanges, prepareWorkspace, removeWorkspace } from './workspace.ts';

// The other end of the worker endpoint: what `bulig worker` runs. It asks the kernel for a stage, makes a folder for it from its own
// clone of the repository, runs the very same Claude process the in-process worker runs, says it is alive every few seconds, and
// hands back the answer. It never touches the database and never commits or pushes.

export interface RemoteWorkerOptions {
  kernelUrl: string;
  workerId: string;
  token: string;
  /** How many stages this worker runs at once. The kernel may allow fewer. */
  slots: number;
  /** The kernel's name for a repository (a path on its machine) to this machine's clone of it. Only these repositories are asked for. */
  repos: Record<string, string>;
  /** Where stage folders are made. */
  workdir: string;
  claudeBin?: string | undefined;
  timeoutMs?: number | undefined;
  extraArgs?: string[] | undefined;
  passEnv?: string[] | undefined;
  allowDomains?: string[] | undefined;
  /** Install the repo's packages before each stage (ADR 0013), as the in-process worker does. Default true. */
  installPackages?: boolean | undefined;
  /** How long that install may take, in ms. Default 300000. */
  installTimeoutMs?: number | undefined;
  /**
   * Claude's login token, when it comes from a file and not from the environment. It goes to the environment run() is given as
   * CLAUDE_CODE_OAUTH_TOKEN, after the allowlist; run() hands it to that run's credential proxy on this machine, and Claude itself gets
   * only a run token (ADR 0017 point 6).
   */
  claudeToken?: string | undefined;
  /** The environment Claude's own is built from. Default process.env. Only the allowlist in the worker plugin reaches it. */
  env?: NodeJS.ProcessEnv | undefined;
  /**
   * A stage is given up on (Claude is stopped, nothing is sent) when the kernel has not answered a heartbeat for this long. Default: the kernel's own
   * limit, sent with each stage (`heartbeatTimeoutMs`); 30000 with a kernel that does not say. It is checked when a heartbeat fails, so a little later.
   */
  lossMs?: number | undefined;
  /** Largest patch a stage may send back, if smaller than what the kernel allows (it says so with each stage). Default: the kernel's. */
  maxPatchBytes?: number | undefined;
  /** First wait after a failed call, in ms; it doubles up to 5 s. Default 1000. */
  retryMs?: number | undefined;
  /** Host names (not addresses) the kernel may be reached at over plain http, such as a MagicDNS name on the tailnet. */
  allowHttpHosts?: string[] | undefined;
  fetch?: typeof fetch | undefined;
  log?: ((line: string) => void) | undefined;
  /** For tests: act as a worker whose heartbeats do not get through while its Claude carries on. */
  dropHeartbeats?: (() => boolean) | undefined;
  /**
   * Canary values this worker planted (ADR 0017 point 5): screened for like its login, its passEnv values and its gateway token, and
   * reported as `canary`. Any value carrying the canary marker is refused anyway.
   */
  canaries?: string[] | undefined;
  /** For tests: the screen to use in place of @bulig/secret-scan's (one that throws, or a control with none). */
  screen?: ScreenFn | undefined;
}

export interface RemoteWorker {
  /** Stop asking for work, stop every Claude run, and send nothing for stages in flight. The kernel notices the silence and offers them again. */
  stop(): Promise<void>;
  /** Stages in flight right now. */
  running(): number;
}

/**
 * The token travels in a header, so the road must be private. Allowed without TLS: this machine and a Tailscale address (WireGuard
 * encrypts the tunnel), written as an IP address or as `localhost`. A name is allowed only when it is listed in `allowHttpHosts`
 * (for example a MagicDNS name such as box.tailnet.ts.net): a name is not proof of where it points. Anything else must be https.
 */
export function assertSafeKernelUrl(raw: string, allowHttpHosts: readonly string[] = []): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--kernel ${JSON.stringify(raw)} is not a URL`);
  }
  if (url.protocol === 'https:') return url;
  if (url.protocol !== 'http:') throw new Error('--kernel must start with http:// or https://');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || isLoopbackOrTailnet(host) || allowHttpHosts.map((h) => h.toLowerCase()).includes(host)) return url;
  throw new Error(`--kernel ${url.origin} is plain http to a host that is not this machine or a Tailscale address, which would send the token in the clear. Use https, the Tailscale address, or name the host with --allow-http-host.`);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const SAFE_ID = /^[A-Za-z0-9_-]{1,100}$/;

export function startRemoteWorker(opts: RemoteWorkerOptions): RemoteWorker {
  const base = assertSafeKernelUrl(opts.kernelUrl, opts.allowHttpHosts);
  // Made with the process's umask and never chmod-ed, so a shared group's access (umask 0002) is whatever the unit asked for.
  mkdirSync(opts.workdir, { recursive: true });
  const doFetch = opts.fetch ?? fetch;
  const log = opts.log ?? (() => {});
  const dropped = droppedSourcesWarning(opts.extraArgs);
  if (dropped) log(dropped);
    const retryMs = opts.retryMs ?? 1000;
  const children = new Set<ChildProcess>();
  const claudeEnv = (): NodeJS.ProcessEnv => {
    const env = buildClaudeEnv(opts.env ?? process.env, opts.passEnv);
    if (opts.claudeToken) env.CLAUDE_CODE_OAUTH_TOKEN = opts.claudeToken;
    return env;
  };
  const aborts = new Set<(why: string) => void>();
  const stopper = new AbortController();
  let inFlight = 0;

  const call = async (path: string, body: unknown, timeoutMs: number): Promise<{ status: number; json: unknown }> => {
    const res = await doFetch(new URL(path, base), {
      method: 'POST',
      headers: { authorization: `Bearer ${opts.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.any([stopper.signal, AbortSignal.timeout(timeoutMs)]),
    });
    const raw = await res.text();
    let json: unknown;
    try {
      json = raw ? JSON.parse(raw) : undefined;
    } catch {
      json = undefined;
    }
    return { status: res.status, json };
  };

  async function claim(): Promise<Assignment | undefined> {
    const body: ClaimRequest = { workerId: opts.workerId, slots: opts.slots, projects: Object.keys(opts.repos) };
    const r = await call(CLAIM_PATH, body, CLIENT_CLAIM_TIMEOUT_MS);
    if (r.status === 204) return undefined;
    if (r.status === 200) return r.json as Assignment;
    throw new Error(r.status === 401 ? 'the kernel refused the token' : `claim answered ${r.status}`);
  }

  async function execute(a: Assignment): Promise<void> {
    inFlight++;
    let aborted: string | undefined;
    let current: ChildProcess | undefined;
    let lastOk = Date.now();
    const lossMs = opts.lossMs ?? a.heartbeatTimeoutMs ?? 30_000;
    const abort = (why: string) => {
      if (aborted) return;
      aborted = why;
      log(`stage ${a.request.stage} (${a.stageId}) stopped: ${why}`);
      if (current) terminate(current, 3000);
    };
    aborts.add(abort);
    const ids = { stageId: a.stageId, attempt: a.attempt, generation: a.generation };
    let beating = false;
    const beat = setInterval(() => {
      if (beating || aborted) return;
      if (opts.dropHeartbeats?.()) return;
      beating = true;
      const hb: HeartbeatRequest = ids;
      call(HEARTBEAT_PATH, hb, Math.max(1000, a.heartbeatMs * 2))
        .then((r) => {
          if (r.status === 200) lastOk = Date.now();
          else if (r.status === 409) abort('the kernel no longer has this stage with us');
          else if (r.status === 401) abort('the kernel refused the token');
          // Any other answer (a 500, a 404 from an old kernel, a proxy's 502) is not "alive": it counts toward losing contact, so a
          // worker attached to a broken kernel stops its Claude run instead of burning quota.
          else if (Date.now() - lastOk > lossMs) abort(`the kernel keeps answering ${r.status} to heartbeats`);
        })
        .catch(() => {
          if (Date.now() - lastOk > lossMs) abort('lost contact with the kernel');
        })
        .finally(() => {
          beating = false;
        });
    }, a.heartbeatMs);

    /** Send a result until the kernel answers it. Gives the final answer's status, or undefined when there was none. */
    const post = async (body: ResultRequest): Promise<number | undefined> => {
      const since = Date.now();
      for (;;) {
        if (aborted) return undefined;
        try {
          const r = await call(RESULT_PATH, body, 120_000);
          if (r.status === 200) return 200;
          if (r.status === 409 || r.status === 401 || r.status === 400 || r.status === 413) {
            log(`the kernel did not take the result of ${a.request.stage} (${r.status})`);
            return r.status;
          }
        } catch {
          // fall through and try again
        }
        if (Date.now() - since > lossMs) return undefined;
        await sleep(Math.min(1000, retryMs));
      }
    };
    const failed = (error: string): ResultRequest => ({ ...ids, outcome: 'failed', output: { error } });

    // THE WORKER'S SCREEN (ADR 0017 point 5): this side holds the Claude login, the passEnv values and the gateway token, and the kernel
    // holds none of them, so this side checks every result for them before it is sent. An exact value, a canary or the marker anywhere
    // in the result or the changes: only a refusal note is sent, with no text and no patch. A shape only: sent, with a flag.
    // This stage's run token (ADR 0017 point 6): run() starts a credential proxy on this machine that holds the real login, and the
    // child gets only this token. The screen holds both: the token is dead once the run ends, but no result should carry it.
    const runToken = newRunToken();
    let held: { known: string[]; canaries: string[] } | undefined;
    const heldNow = () => (held ??= { known: heldSecrets(claudeEnv(), opts.env ?? process.env, [opts.token, opts.claudeToken, runToken]), canaries: opts.canaries ?? [] });
    // The folder's git directory, pinned once the folder is made and before anything runs in it (the review of #157, finding 1).
    let pin: GitPin | undefined;
    /** Set when the stage changed the folder's `.git`: then no git command runs there, and only a refusal is sent. */
    let gitChanged: string | undefined;
    const screened = async (body: ResultRequest, start: StageStart | undefined): Promise<ResultRequest> => {
      if (gitChanged) {
        log(`stage ${a.request.stage} (${a.stageId}): refused, ${gitChanged}; no git command was run in its folder and only the refusal note is sent`);
        const note = { ...UNCHECKED_NOTE, kinds: [], fields: [] };
        return { ...ids, outcome: 'failed', output: { error: refusalError(note), screen: note } };
      }
      const verdict = await screenRun(body.output as Record<string, unknown>, pin, start, heldNow(), opts.screen);
      if (verdict.action === 'send') return body;
      if (verdict.action === 'refuse') {
        log(`stage ${a.request.stage} (${a.stageId}): the screen refused it (${screenLine(verdict.note)}); only the refusal note is sent`);
        return { ...ids, outcome: 'failed', output: { error: refusalError(verdict.note), screen: verdict.note } };
      }
      log(`stage ${a.request.stage} (${a.stageId}): the screen flagged credential-shaped text (${screenLine(verdict.note)})`);
      const output = body.outcome === 'failed' && typeof body.output.error === 'string' ? { ...body.output, error: blankTokens(body.output.error) } : body.output;
      return { ...body, output: { ...output, screen: verdict.note } };
    };
    /**
     * Screen, then send. `start` is given for a completed edit stage, whose changes go out too. A kernel from before repoFacts or the
     * screen note refuses the whole result (its schema is strict) with a 400: it is sent once more without them, so a worker that is
     * newer than its kernel still delivers its work, and a refusal still carries no text (its error is made from the note).
     */
    const deliver = async (body: ResultRequest, start?: StageStart): Promise<void> => {
      const sent = await screened(body, start);
      if (aborted) return;
      if ((await post(sent)) !== 400 || aborted) return;
      const { repoFacts: _facts, screen: _note, ...rest } = sent.output;
      if (!_facts && !_note) return;
      // The flag is the only place a shape hit is told: say here that the card will not show it.
      if (_note && !_note.refused) log(`stage ${a.request.stage} (${a.stageId}): the kernel is older than the screen, so the flag (${screenLine(_note)}) was dropped and the result resent without it; the card will not show it`);
      else if (_note) log(`stage ${a.request.stage} (${a.stageId}): the kernel is older than the screen, so the refusal note was dropped; the refusal is resent as its error text alone`);
      await post({ ...sent, output: rest });
    };

    const clone = opts.repos[a.workspace.repo];
    const dir = join(opts.workdir, a.stageId);
    // Set before the folder is made: a prepare that fails half way (the worktree was added, the patch did not apply) leaves a folder to remove.
    let prepared = false;
    try {
      if (!clone || !SAFE_ID.test(a.stageId)) {
        await deliver(failed(`worker "${opts.workerId}" has no copy of ${a.workspace.repo}`));
        return;
      }
      try {
        prepared = true;
        await prepareWorkspace(clone, dir, a.workspace.base, a.workspace.patch ? Buffer.from(a.workspace.patch, 'base64') : undefined);
        // A linked worktree of this machine's clone, whatever its `.git` will say after the stage.
        pin = await gitPinBeforeRun(dir, clone);
        if (!pin) throw new Error('the stage folder is not a git work folder');
      } catch (err) {
        await deliver(failed(`could not prepare the workspace on worker "${opts.workerId}": ${err instanceof Error ? err.message : String(err)}`));
        return;
      }
      if (aborted) return;
      const req: StageRequest = { ...a.request, cwd: dir };
      // Packages go in before Claude starts (ADR 0013). A failed install is only logged, and the stage runs anyway. Its process is `current`
      // while it runs, so an abort stops it like it stops Claude. The stage is told what happened, also when nothing was installed.
      const installed = await installPackages(dir, {
        enabled: opts.installPackages,
        timeoutMs: opts.installTimeoutMs,
        allowDomains: opts.allowDomains,
        env: opts.env,
        log: { info: log, warn: log },
        onSpawn: (child) => {
          current = child;
          if (aborted) terminate(child, 3000);
          return () => {
            if (current === child) current = undefined;
          };
        },
      });
      if (aborted) return;
      const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
      const stageReq: StageRequest = { ...req, prompt: withTimeNote(withInstallNote(req.prompt, installed), timeoutMs) };
      // Where an edit stage starts, read before it runs, so its commits and changes are screened against a commit it could not move.
      const start = a.request.mode === 'edit' ? await stageStart(pin) : undefined;
      const out = await run(
        opts.claudeBin ?? 'claude',
        buildArgs(stageReq, opts.extraArgs, opts.allowDomains),
        dir,
        timeoutMs,
        claudeEnv(),
        children,
        (child) => {
          current = child;
          if (aborted) terminate(child, 3000);
          return () => {
            if (current === child) current = undefined;
          };
        },
        log,
        { runToken },
      );
      // A stage the kernel took back, or a worker being stopped, says nothing: the kernel has already moved on, or will.
      if (aborted) return;
      // Before any git command in the folder: is `.git` still what it was? If not, `screened` sends only a refusal.
      gitChanged = await gitPinAfterRun(pin, dir);
      if (gitChanged) {
        await deliver(failed('refused'));
        return;
      }
      if (!out.ok) {
        await deliver(failed(out.error ?? 'unknown failure'));
        return;
      }
      // Read before the changes are collected, from the same folder the run used. Undefined when it cannot be read: the gate then asks for a record of every path.
      const repoFacts = await repoFactsOf(dir);
      let patch: Buffer = Buffer.alloc(0);
      if (a.request.mode === 'edit') {
        try {
          patch = await collectChanges(pin!, Math.min(opts.maxPatchBytes ?? Infinity, a.maxPatchBytes ?? 8 * 1024 * 1024));
        } catch (err) {
          await deliver(failed(`could not collect the changes: ${err instanceof Error ? err.message : String(err)}`));
          return;
        }
      }
      const output = { result: out.result, ...(out.costUsd !== undefined && { costUsd: out.costUsd }), ...(out.sessionId && { sessionId: out.sessionId }), ...(out.evidence && { evidence: out.evidence }) };
      const completed: ResultRequest = {
        ...ids,
        outcome: 'completed',
        output: { ...output, ...(repoFacts && { repoFacts }) },
        ...(patch.length > 0 && { patch: patch.toString('base64') }),
      };
      await deliver(completed, start);
    } finally {
      clearInterval(beat);
      aborts.delete(abort);
      if (prepared) await removeWorkspace(clone!, dir).catch(() => {});
      inFlight--;
    }
  }

  async function loop(): Promise<void> {
    let wait = retryMs;
    while (!stopper.signal.aborted) {
      try {
        const a = await claim();
        wait = retryMs;
        if (a) await execute(a);
      } catch (err) {
        if (stopper.signal.aborted) return;
        log(`${err instanceof Error ? err.message : String(err)}; trying again in ${wait} ms`);
        await sleep(wait);
        wait = Math.min(wait * 2, 5000);
      }
    }
  }

  const loops = Array.from({ length: opts.slots }, () => loop());
  return {
    running: () => inFlight,
    async stop() {
      stopper.abort();
      for (const abort of [...aborts]) abort('worker stopping');
      for (const c of children) terminate(c, 3000);
      await Promise.allSettled(loops);
    },
  };
}
