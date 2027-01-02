import { appendFileSync, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { inspect } from 'node:util';
import { definePlugin, type BuligEvent, type Plugin, type PluginContext } from '@bulig/plugin-sdk';
import { isRepoPath, MAX_SCOPE_ENTRIES, matchesScope, normalizeScopeEntry } from '@bulig/scope';
import { readCredential } from '@bulig/credentials';
import { DROPPED_ENV as GH_DROPPED_ENV, GitDirError, gitConfigEnv, kernelGit, pinGitDir, pinnedConfig, type GitPin } from '@bulig/git';
import { exec, NO_SUBMODULE_PUSH, type ExecResult } from './exec.ts';
import { onDeployRequested } from './deploy.ts';
import { onRevertRequested } from './revert.ts';
import { clipText } from '@bulig/text';
import type { ScreenNote } from '@bulig/secret-scan';
import { refusalText, screenCommit, screenDoor, screenPush, type DoorVerdict, type ScreenFn } from './screen.ts';

export type { ScreenFn } from './screen.ts';

export interface GithubConfig {
  /** The gh binary. Default "gh". */
  ghBin?: string;
  /** The git binary. Default "git". */
  gitBin?: string;
  /** Name of an environment variable that holds a GitHub token. It is passed on as GH_TOKEN. */
  tokenEnv?: string;
  /**
   * A file name in $CREDENTIALS_DIRECTORY (systemd LoadCredential=) that holds the token, for a server that keeps secrets out of the
   * environment. Default "gh-token", used when that file exists. A credential wins over tokenEnv. Naming one that is not there, with
   * no tokenEnv to fall back on, stops the plugin at start.
   */
  tokenCredential?: string;
  /** Name and email put on the commits this plugin makes. Without them, git's own identity is used. */
  authorName?: string;
  authorEmail?: string;
  /** Treat a PR with no checks at all as allowed to merge. Default false. */
  allowNoChecks?: boolean;
  /** Base branch for new PRs. Default is the repo's default branch. */
  baseBranch?: string;
  /** How many times to try a push or a PR call that fails in a way that looks temporary, 1 to 10. Default 3. A commit tries to read the base branch at least 7 times. */
  tries?: number;
  /** Wait before the second try, in ms, 0 to 600000. It doubles each time. Default 2000. */
  retryDelayMs?: number;
  /** How long to wait for pending checks to finish before giving up, in ms, 0 to 86400000 (a day). Default 900000 (15 minutes). */
  checksWaitMs?: number;
  /** How often to look at pending checks again, in ms, 1 to 3600000 (an hour). Default 15000. */
  checksPollMs?: number;
  /**
   * How long the checks step waits for the first check to show up on a PR head that was just pushed, in ms. GitHub takes a few
   * seconds to register a workflow's runs, so a head with no checks yet is not yet a head with no checks. 0 to 86400000, default 60000. The merge
   * step does not wait for this: by the time anyone approves a merge, the checks have long been there.
   */
  checksGraceMs?: number;
  /** Longest a single gh call may run, in ms, 1 to 3600000 (an hour). A call that hangs is killed and counts as a temporary failure. Default 120000. */
  ghTimeoutMs?: number;
  /**
   * Canary values this side planted (ADR 0017 point 5): screened for like the token, and reported as `canary`. Any value carrying the
   * canary marker is refused anyway, so this is only needed for a canary without it. The same key as the `worker-claude-code` config.
   */
  canaries?: string[];
}

class StepError extends Error {}

/**
 * The timing settings: the least, the most and the default of each. The upper limits keep every timer, the last doubled retry wait
 * included, below the 2^31 - 1 ms Node can wait: a longer timer fires at once.
 */
const TIMINGS = {
  tries: [1, 10, 3],
  retryDelayMs: [0, 600_000, 2000],
  checksWaitMs: [0, 86_400_000, 900_000],
  checksPollMs: [1, 3_600_000, 15_000],
  checksGraceMs: [0, 86_400_000, 60_000],
  ghTimeoutMs: [1, 3_600_000, 120_000],
} as const;
type Timing = keyof typeof TIMINGS;

/** Every timing setting, checked. Only a setting that is left out gets its default; anything but a whole number in range is refused by name. */
function readTimings(cfg: GithubConfig): Record<Timing, number> {
  const read = (key: Timing): number => {
    const [min, max, byDefault] = TIMINGS[key];
    const v: unknown = cfg[key];
    if (v === undefined) return byDefault;
    if (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max) return v;
    // inspect for the rest: JSON shows NaN and Infinity as null.
    const shown = typeof v === 'string' ? JSON.stringify(v) : inspect(v, { depth: 0, breakLength: Infinity });
    throw new Error(`github: ${key} must be a whole number from ${min} to ${max}, not ${clipText(shown, 100)}`);
  };
  return Object.fromEntries((Object.keys(TIMINGS) as Timing[]).map((key) => [key, read(key)])) as Record<Timing, number>;
}

/** Git's empty tree: what `baseOf` answers when there is no base to start from. It is a tree, not a commit. */
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/** The line a commit carries so a repeated request for the same stage attempt can find it. */
const STAGE_TRAILER = 'Bulig-Stage';

const str = (p: unknown, key: string): string => {
  const v = (p as Record<string, unknown> | null)?.[key];
  if (typeof v !== 'string' || v === '') throw new StepError(`payload is missing "${key}"`);
  return v;
};
const num = (p: unknown, key: string): number => {
  const v = (p as Record<string, unknown> | null)?.[key];
  if (typeof v !== 'number') throw new StepError(`payload is missing "${key}"`);
  return v;
};

/** Errors that usually pass if you try again: GitHub hiccups and network drops. */
export const TRANSIENT = /internal server error|bad gateway|service unavailable|gateway time-?out|HTTP 5\d\d|\b50[0-4]\b|timed out|connection (reset|refused|closed)|(failed|couldn't) (to )?connect to|error connecting to|network is unreachable|no route to host|could not resolve host|temporarily unavailable|early EOF|RPC failed|unexpected disconnect/i;

/**
 * Refuse to touch a job worktree that is reached through a symlink. `<repo>/.worktrees` and
 * `<repo>/.worktrees/<jobId>` must be real directories (checked with lstat, which does not follow links), and
 * what `cwd` resolves to must lie inside the resolved repo. A link planted there could otherwise point a
 * reset or a removal at some other repo. A path that does not exist yet passes: nothing can be reached through it.
 */
export function assertPlainWorktree(repoPath: string, cwd: string): void {
  for (const p of [join(repoPath, '.worktrees'), cwd]) {
    let st;
    try {
      st = lstatSync(p);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new StepError(`refusing: cannot inspect ${p}: ${(err as Error).message}`);
    }
    if (st.isSymbolicLink()) throw new StepError(`refusing: ${p} is a symlink`);
  }
  if (!existsSync(cwd)) return;
  const rel = relative(realpathSync(repoPath), realpathSync(cwd));
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) throw new StepError(`refusing: ${cwd} resolves outside the repo`);
}


/** Every path git would put in a commit if the whole tree were added: tracked changes, staged changes, new files, both ends of a rename. Ignored files are left out. */
export function parseStatusZ(out: string): string[] {
  const parts = out.split('\0');
  const seen = new Set<string>();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i]!;
    if (entry.length < 4) continue;
    seen.add(entry.slice(3));
    // A rename or copy is followed by the path it came from.
    if (/[RC]/.test(entry.slice(0, 2))) {
      const from = parts[++i];
      if (from) seen.add(from);
    }
  }
  return [...seen].sort();
}

type Changed = { mode: string; path: string };
const RAW_HEADER = /^:\d{6} (\d{6}) [0-9a-f]{40,64} [0-9a-f]{40,64} [A-Z]\d*$/;

/** `git diff --raw -z --no-abbrev --no-renames` as each path with its new mode, or undefined when any part of it does not read. */
export function parseRawDiffZ(out: string): Changed[] | undefined {
  const parts = out.split('\0');
  if (parts.pop() !== '' || parts.length % 2) return undefined;
  const changed: Changed[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    const mode = RAW_HEADER.exec(parts[i]!)?.[1];
    const path = parts[i + 1];
    if (!mode || !path) return undefined;
    changed.push({ mode, path });
  }
  return changed;
}

/** The first part of this path (from the repo root down) that is a symlink, or undefined. A part that does not exist is fine. */
export function symlinkOnPath(root: string, rel: string): string | undefined {
  const parts = rel.split('/');
  for (let n = 1; n <= parts.length; n++) {
    const sub = parts.slice(0, n).join('/');
    try {
      if (lstatSync(join(root, sub)).isSymbolicLink()) return sub;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
      throw err;
    }
  }
  return undefined;
}

/** True when no part of the path is empty, "." or "..", so it can be looked up under the worktree. Any characters otherwise. */
const hasPlainParts = (path: string): boolean => path.split('/').every((part) => part !== '' && part !== '.' && part !== '..');

const lstatOrNull = (p: string) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};
const hasWildcard = (pattern: string) => /[*?]/.test(pattern);
const MAX_LISTED = 20;
const listed = (paths: string[]) => (paths.length > MAX_LISTED ? `${paths.slice(0, MAX_LISTED).join(', ')} and ${paths.length - MAX_LISTED} more` : paths.join(', '));

export interface ScopeRules {
  scope: string[];
  allow: string[];
  mode: 'enforce' | 'warn';
}

/**
 * Read and check the scope that came with a commit request. This is the enforcement point, so it trusts nothing:
 * a missing, empty, malformed, absolute, ".." or too broad scope is refused, and so is a scope line that names a
 * symlink (or a path behind one) in this worktree. With no worktree given, that last look is left out.
 */
export function readScopeRules(payload: unknown, cwd: string | undefined): ScopeRules {
  const p = (payload ?? {}) as Record<string, unknown>;
  const strings = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);
  const given = strings(p.scope);
  if (!given || given.length === 0) throw new StepError('no approved scope was given with the commit request, so nothing was committed');
  const allowGiven = p.scopeAllow === undefined ? [] : strings(p.scopeAllow);
  if (!allowGiven) throw new StepError('invalid scope: scopeAllow must be a list of paths');
  const mode = p.scopeMode === undefined ? 'enforce' : p.scopeMode;
  if (mode !== 'enforce' && mode !== 'warn') throw new StepError(`invalid scope: scopeMode must be "enforce" or "warn", not ${JSON.stringify(mode)}`);
  const allowBroad = p.allowBroadScope === true;
  if (given.length > MAX_SCOPE_ENTRIES) throw new StepError(`invalid scope: ${given.length} entries, the most is ${MAX_SCOPE_ENTRIES}`);

  const clean = (list: string[]): string[] => {
    const out: string[] = [];
    const problems: string[] = [];
    for (const raw of list) {
      const r = normalizeScopeEntry(raw, { allowBroad });
      if (!r.ok) {
        problems.push(r.error);
        continue;
      }
      if (cwd !== undefined && !hasWildcard(r.pattern)) {
        const link = symlinkOnPath(cwd, r.pattern);
        if (link) problems.push(`${JSON.stringify(raw)}: ${JSON.stringify(link)} is a symlink, and a symlink is never part of the scope`);
      }
      out.push(r.pattern);
    }
    if (problems.length) throw new StepError(`invalid scope: ${problems.join('; ')}`);
    return out;
  };
  return { scope: clean(given), allow: clean(allowGiven), mode };
}

/** gh messages that mean the PR cannot be merged as it stands: a conflict, or branch protection that wants a review or a check nobody is going to supply. */
const PERMANENT_MERGE_FAILURE =
  /conflict|not mergeable|cannot be cleanly created|not in a mergeable state|base branch policy|branch protection|protected branch|required status check|required (code )?reviews?|review is required|approving reviews?|reviews? (is|are) required/i;

export type Check = { name?: string; bucket?: string; state?: string; link?: string };

/** Sort checks into failing and pending. Unknown buckets count as pending, to stay on the safe side. */
export function judgeChecks(checks: Check[]): { failing: string[]; pending: string[] } {
  const failing: string[] = [];
  const pending: string[] = [];
  for (const c of checks) {
    const name = c.name ?? '(unnamed)';
    const bucket = c.bucket ?? '';
    if (bucket === 'pass' || bucket === 'skipping') continue;
    if (bucket === 'fail' || bucket === 'cancel') failing.push(name);
    else pending.push(name);
  }
  return { failing, pending };
}

/** A check run from `GET /repos/{o}/{r}/commits/{sha}/check-runs?filter=latest`, as the plugin asks gh to print it. */
export type CheckRunEntry = { name?: string; status?: string; conclusion?: string | null; details_url?: string | null };
/** A commit status from `GET /repos/{o}/{r}/commits/{sha}/status` (the combined status). */
export type StatusEntry = { context?: string; state?: string; target_url?: string | null };

/** A check state (GraphQL spelling, upper case) in gh's buckets, as pkg/cmd/pr/checks/aggregate.go sorts them. Unknown is pending. */
export function bucketOf(state: string): string {
  if (state === 'SUCCESS') return 'pass';
  if (state === 'SKIPPED' || state === 'NEUTRAL') return 'skipping';
  // STARTUP_FAILURE (a workflow that never started) never resolves on its own, so it fails rather than waits.
  if (state === 'ERROR' || state === 'FAILURE' || state === 'TIMED_OUT' || state === 'ACTION_REQUIRED' || state === 'STARTUP_FAILURE') return 'fail';
  if (state === 'CANCELLED') return 'cancel';
  return 'pending'; // EXPECTED, REQUESTED, WAITING, QUEUED, PENDING, IN_PROGRESS, STALE, anything new
}

/**
 * Turn the commit's check runs and statuses into the checks `gh pr checks --json name,bucket,state,link` would print.
 * `gh pr checks --json` only arrived after gh 2.45 (what Ubuntu 24.04 ships), so the plugin reads the REST API instead.
 *
 * Nothing is dropped or merged here, so a pass can never hide a failure. GitHub does the only deduping: filter=latest
 * returns the latest run of a check per check suite, and the combined status the latest status per context. Runs in
 * different suites all count: a pull_request run that failed is never hidden by a later push run of the same name
 * that passed (gh's own dedupe would hide it when it cannot see the event). A failed run keeps blocking until it is
 * re-run and passes. Erring this way can block a merge gh would allow, never the other way round.
 */
export function checksFromApi(runs: CheckRunEntry[], statuses: StatusEntry[]): Check[] {
  const out: Check[] = [];
  for (const r of runs) {
    const status = (r.status ?? '').toUpperCase();
    const state = status === 'COMPLETED' ? (r.conclusion ?? '').toUpperCase() : status;
    out.push({ name: r.name || undefined, bucket: bucketOf(state), state, ...(r.details_url && { link: r.details_url }) });
  }
  for (const c of statuses) {
    const state = (c.state ?? '').toUpperCase();
    out.push({ name: c.context || undefined, bucket: bucketOf(state), state, ...(c.target_url && { link: c.target_url }) });
  }
  return out;
}

/** A failing check, by name, with its link when GitHub gave one. */
export type NamedCheck = { name: string; link?: string };

/** How a wait for a commit's checks ended. `stopped`: the job ended, the plugin stopped, or the gate already answered for itself. */
export type ChecksOutcome =
  | { outcome: 'stopped' }
  | { outcome: 'passed'; count: number; skipped?: number }
  | { outcome: 'failing'; failing: string[]; named: NamedCheck[] }
  | { outcome: 'pending'; pending: string[]; minutes: number }
  | { outcome: 'nochecks' }
  | { outcome: 'error'; error: string }
  | { outcome: 'incomplete'; detail: string };

/** One stopper per registered copy of the plugin. stop() runs them all, which ends any wait for checks. */
const stoppers = new Set<() => void>();

/**
 * The github plugin. `screen` is the one the door uses: `screen()` of @bulig/secret-scan by default. Tests swap it (one that throws, a
 * control with none); nothing in the config can.
 */
export function createGithub(deps: { screen?: ScreenFn } = {}): Plugin {
  return definePlugin({
    manifest: {
      name: 'github',
      version: '0.1.0',
      sdk: '1',
      description: 'Branches, pull requests, checks and merging, through git and the gh CLI.',
      provides: { stages: ['worktree', 'commit', 'sync', 'pr', 'checks', 'merge', 'deploy', 'revert'] },
      subscribes: [
        'worktree.requested',
        'worktree.reset.requested',
        'worktree.cleanup.requested',
        'commit.requested',
        'sync.requested',
        'pr.requested',
        'checks.requested',
        'merge.requested',
        'deploy.requested',
        'revert.requested',
        'job.status',
      ],
      emits: [
        'worktree.ready',
        'worktree.failed',
        'worktree.reset.done',
        'worktree.reset.failed',
        'worktree.cleaned',
        'worktree.cleanup.failed',
        'commit.done',
        'commit.failed',
        'sync.done',
        'sync.failed',
        'pr.opened',
        'pr.failed',
        'checks.passed',
        'checks.failed',
        'pr.merged',
        'merge.refused',
        'merge.failed',
        'deploy.done',
        'deploy.failed',
        'revert.opened',
        'revert.failed',
      ],
      needs: ['git.push', 'gh.pr'],
    },
    stop() {
      for (const stopOne of stoppers) stopOne();
      stoppers.clear();
    },
    register(ctx: PluginContext) {
      ctx.require('git.push');
      ctx.require('gh.pr');
      const cfg = ctx.config as GithubConfig;
      // A string would be read one character at a time and a number not at all: the door would look for nothing and say nothing.
      if (cfg.canaries !== undefined && (!Array.isArray(cfg.canaries) || cfg.canaries.some((c) => typeof c !== 'string'))) {
        throw new Error('github: canaries must be a list of strings (the canary values this side planted)');
      }
      const { tries, retryDelayMs, checksWaitMs, checksPollMs, checksGraceMs, ghTimeoutMs } = readTimings(cfg);
      const gh = cfg.ghBin ?? 'gh';
      const git = cfg.gitBin ?? 'git';

      // The token goes only to calls that talk to GitHub: gh, and the git commands that push or fetch. Commits,
      // resets and status never get it. Without a tokenEnv, the ambient login is used, as before.
      // A credential file first, then the variable. The token goes into the environment of the one child that needs it, never into this process's.
      const tokenFromConfig = (): string | undefined => readCredential(cfg.tokenCredential ?? 'gh-token') ?? (cfg.tokenEnv ? process.env[cfg.tokenEnv] : undefined);
      if (cfg.tokenCredential !== undefined && !tokenFromConfig()) {
        throw new Error(`github: tokenCredential "${cfg.tokenCredential}" is not a file in $CREDENTIALS_DIRECTORY, and ${cfg.tokenEnv ? `the variable ${cfg.tokenEnv} is not set either` : 'tokenEnv is not set'}. Add the credential or set the variable.`);
      }
      // The variables a token can sit in. A call that does not talk to GitHub gets none of them, whatever else it keeps.
      const tokenVars = new Set(['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN', ...(cfg.tokenEnv ? [cfg.tokenEnv] : [])]);
      const env = (withToken: boolean): NodeJS.ProcessEnv => {
        if (!withToken) return Object.fromEntries(Object.entries(process.env).filter(([k]) => !tokenVars.has(k)));
        const token = tokenFromConfig();
        if (token) return { ...process.env, GH_TOKEN: token };
        if (cfg.tokenEnv) throw new StepError(`config tokenEnv is "${cfg.tokenEnv}" but that environment variable is not set`);
        return process.env; // no token configured: the ambient login, as before
      };
      // Every git call is built by @bulig/git: hooks, fsmonitor, pagers, editors, external diff and the rest switched off on the command
      // line, where a repository's own config cannot undo them. A job worktree is written by a Claude stage, so a hook or config it plants
      // would otherwise run here, outside the stage sandbox. Keep it that way: no git call may be made except through runGit.
      // A job worktree is always reached through its GitPin (jobPin): its git directory comes from the repository it hangs off, never from
      // the `.git` file a stage could have rewritten, and a `.git` that no longer points there refuses the step (the review of #157).
      // The bot signs its own commits, so the history shows who did the work and your identity is never borrowed.
      if (Boolean(cfg.authorName) !== Boolean(cfg.authorEmail)) {
        throw new Error('github: set both authorName and authorEmail, or neither (only one of them is set)');
      }
      const IDENTITY = cfg.authorName && cfg.authorEmail ? ['-c', `user.name=${cfg.authorName}`, '-c', `user.email=${cfg.authorEmail}`] : [];
      // `withToken` calls talk to the remote, so they keep the user's global git config (the credential helper lives there). A commit made
      // without a configured bot identity keeps it too: the author then comes from the machine user, as it always has. A merge makes a
      // commit, so it is treated the same way, and so does a revert.
      const runGit = async (where: string | GitPin, args: string[], withToken = false): Promise<ExecResult> => {
        const ambient = withToken || ((args.includes('commit') || args.includes('merge') || args.includes('revert')) && IDENTITY.length === 0);
        const baseEnv = env(withToken);
        if (typeof where === 'string') {
          const cmd = kernelGit(args, { ambientConfig: ambient, baseEnv });
          return exec(git, cmd.args, { cwd: where, env: cmd.env });
        }
        if (withToken && where.inside) throw new StepError("the job folder's git directory is inside the folder a stage writes to, so nothing is fetched or pushed from it");
        // Reading the config needs no token: the same files are read either way.
        const config = await pinnedConfig(where, { ambientConfig: ambient, baseEnv: env(false), bin: git });
        const cmd = kernelGit(args, { ambientConfig: ambient, baseEnv, pin: where, config });
        return exec(git, cmd.args, { cwd: where.workTree, env: cmd.env });
      };
      // gh runs git itself (to find the repository from its remotes, to look at the worktree, to switch branches after a merge). Every
      // git it starts gets HARDENING through GIT_CONFIG_COUNT, which git reads like `-c`, above every config file. In a job worktree gh is
      // also told the pinned git directory, so it never reads a `.git` file a stage could have rewritten, and the worktree's config is
      // checked first exactly as for a push (pinnedConfig with ambientConfig): config a stage could write that sets anything but plain
      // data refuses the call, and every hook a config file names is switched off by name (the review of #159).
      const runGh = async (where: string | GitPin, args: string[], signal?: AbortSignal): Promise<ExecResult> => {
        let pinned: NodeJS.ProcessEnv = gitConfigEnv();
        if (typeof where !== 'string') {
          if (where.inside) throw new StepError("the job folder's git directory is inside the folder a stage writes to, so gh is not run there");
          const config = await pinnedConfig(where, { ambientConfig: true, baseEnv: env(false), bin: git });
          pinned = { ...gitConfigEnv(config), GIT_DIR: where.gitDir, GIT_WORK_TREE: where.workTree };
        }
        return exec(gh, args, { cwd: typeof where === 'string' ? where : where.workTree, env: { ...ghEnv(), ...pinned }, timeoutMs: ghTimeoutMs, ...(signal && { signal }) });
      };
      /** gh's environment: the token, and none of the variables that would point its git somewhere else or carry other config. */
      const ghEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env(true)).filter(([k]) => !GH_DROPPED_ENV.test(k)));
      // The git directory git made for each job worktree, recorded when it was made: a later step accepts that one and no other, even
      // after a restart (the state survives one), so a git directory a stage made under the repository's worktrees folder never passes.
      const gitDirKey = (cwd: string) => `gitdir:${resolve(cwd)}`;
      /** The GitPin of a job worktree, or a StepError that says why no git command may run there. */
      const jobPin = async (cwd: string): Promise<GitPin> => {
        try {
          const expectGitDir = await ctx.state.get<string>(gitDirKey(cwd));
          return await pinGitDir(cwd, typeof expectGitDir === 'string' ? { expectGitDir } : {});
        } catch (err) {
          throw new StepError(`refusing to run git in the job folder: ${err instanceof GitDirError ? err.message : message(err)}`);
        }
      };
      /** Record the git directory of a job worktree git has just made (or one found already there and pinned from its repository). */
      const recordGitDir = async (cwd: string): Promise<void> => {
        if ((await ctx.state.get(gitDirKey(cwd))) !== undefined) return;
        await ctx.state.set(gitDirKey(cwd), (await jobPin(cwd)).gitDir);
      };
      const forgetGitDir = async (cwd: string): Promise<void> => {
        await ctx.state.delete(gitDirKey(cwd)).catch(() => false);
      };
      const nap = (ms: number, signal?: AbortSignal) =>
        new Promise<void>((res) => {
          if (signal?.aborted) return res();
          const done = () => {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            res();
          };
          const timer = setTimeout(done, ms);
          signal?.addEventListener('abort', done, { once: true });
        });
      // For calls that talk to GitHub. A temporary failure is tried again; any other failure is returned at once.
      // With a signal, the wait between tries ends when the signal fires, and no further try is made.
      const again = async (call: () => Promise<ExecResult>, signal?: AbortSignal, upTo = tries): Promise<ExecResult> => {
        let r = await call();
        for (let n = 1; n < upTo && r.code !== 0 && TRANSIENT.test(r.stderr + r.stdout); n++) {
          ctx.log.warn(`github: temporary failure, trying again (${n}/${upTo - 1})`, clipText((r.stderr || r.stdout).trim(), 200));
          await nap(retryDelayMs * 2 ** (n - 1), signal);
          if (signal?.aborted) break;
          r = await call();
        }
        return r;
      };
      const must = (what: string, r: ExecResult): string => {
        if (r.code !== 0) throw new StepError(`${what} failed (exit ${r.code}): ${clipText((r.stderr || r.stdout).trim(), 500)}`);
        return r.stdout.trim();
      };
      const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

      // The door (ADR 0017 point 5): what this plugin holds that no stage may carry out into a commit, a push or a PR. The token is read
      // when the door runs, so a rotated credential is screened for too.
      const held = () => ({ known: [tokenFromConfig()].filter((v): v is string => typeof v === 'string' && v !== ''), canaries: cfg.canaries ?? [] });
      /** A refusal stops the step with an error that names kinds and places only; a flag (shape rules only) is handed back for the card. */
      const door = (verdict: DoorVerdict, nothing: string): ScreenNote | undefined => {
        if (verdict.action === 'refuse') throw Object.assign(new StepError(refusalText(verdict.note, nothing, verdict.why)), { screen: verdict.note });
        return verdict.action === 'flag' ? verdict.note : undefined;
      };

      // The one place that decides what "the base branch" is, so the worktree start and the reviewer's diff agree.
      // With an origin, origin's copy wins over the local one (the local copy may be stale). A configured
      // baseBranch that resolves nowhere is an error: the PR would still target it.
      const hasOrigin = async (dir: string | GitPin): Promise<boolean> => (await runGit(dir, ['remote', 'get-url', 'origin'])).code === 0;
      const resolveBase = async (dir: string | GitPin, remote: boolean): Promise<string | undefined> => {
        const candidates = cfg.baseBranch
          ? remote ? [`origin/${cfg.baseBranch}`, cfg.baseBranch] : [cfg.baseBranch]
          : remote ? ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'] : ['main', 'master'];
        for (const c of candidates) {
          if ((await runGit(dir, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`])).code === 0) return c;
        }
        if (cfg.baseBranch) throw new StepError(`the configured baseBranch "${cfg.baseBranch}" was not found (tried ${candidates.join(', ')})`);
        return undefined;
      };

      ctx.on('worktree.requested', async (event: BuligEvent) => {
        try {
          const repoPath = resolve(str(event.payload, 'repoPath'));
          const branch = str(event.payload, 'branch');
          if (!event.jobId) throw new StepError('worktree.requested needs a job');
          const cwd = join(repoPath, '.worktrees', event.jobId);
          assertPlainWorktree(repoPath, cwd);
          // A restart can ask twice. If the worktree is already there on this branch, that is the answer.
          const there = existsSync(cwd) ? await runGit(await jobPin(cwd), ['rev-parse', '--abbrev-ref', 'HEAD']) : undefined;
          let base: string | undefined;
          if (!there || there.code !== 0 || there.stdout.trim() !== branch) {
            // Start from the base branch, not from whatever the checkout happens to have open, so the PR carries
            // only this job's work. With a remote, fetch first and prefer origin's copy over a stale local one.
            door(screenDoor({ branch }, held(), deps.screen), 'No worktree was made.');
            const remote = await hasOrigin(repoPath);
            if (remote) must('git fetch', await again(() => runGit(repoPath, ['fetch', 'origin'], true)));
            base = await resolveBase(repoPath, remote);
            if (!base) throw new StepError('could not find a base branch (tried origin/HEAD, origin/main, origin/master, main, master)');
            must('git worktree add', await runGit(repoPath, ['worktree', 'add', '--no-track', cwd, '-b', branch, base]));
            // Git has just made it, before any stage: this is the git directory every later step must find.
            await forgetGitDir(cwd);
          }
          await recordGitDir(cwd);
          ignoreWorktrees(repoPath, await runGit(repoPath, ['rev-parse', '--git-path', 'info/exclude']));
          ctx.emit('worktree.ready', base ? { cwd, branch, base } : { cwd, branch }, event.jobId);
        } catch (err) {
          ctx.emit('worktree.failed', { error: message(err) }, event.jobId);
        }
      });

      // Put a job worktree back to its last commit after a crash. It touches the job's own worktree and nothing else:
      // the path must be <repo>/.worktrees/<jobId> and git must say that directory is itself a worktree root.
      ctx.on('worktree.reset.requested', async (event: BuligEvent) => {
        try {
          const cwd = resolve(str(event.payload, 'cwd'));
          if (!event.jobId || basename(cwd) !== event.jobId || basename(dirname(cwd)) !== '.worktrees') {
            throw new StepError('refusing to reset a directory that is not this job\'s worktree');
          }
          assertPlainWorktree(dirname(dirname(cwd)), cwd);
          if (!existsSync(cwd)) throw new StepError('the job worktree is gone');
          const pin = await jobPin(cwd);
          const top = must('git rev-parse', await runGit(pin, ['rev-parse', '--show-toplevel']));
          if (realpathSync(top) !== realpathSync(cwd)) throw new StepError('refusing to reset: that directory is not a worktree root');
          must('git reset', await runGit(pin, ['reset', '--hard']));
          must('git clean', await runGit(pin, ['clean', '-fd']));
          ctx.emit('worktree.reset.done', { cwd }, event.jobId);
        } catch (err) {
          ctx.emit('worktree.reset.failed', { error: message(err) }, event.jobId);
        }
      });

      // Remove a job's worktree and its local branch when the job ends without merging. The path is rebuilt from the
      // repo and the job id, never taken from the request, and the remote branch is left alone.
      // One at a time: two cleanups racing over the same worktree would trip over each other's git locks.
      let cleaning: Promise<unknown> = Promise.resolve();
      ctx.on('worktree.cleanup.requested', (event: BuligEvent) => {
        const turn = cleaning.then(() => cleanup(event));
        cleaning = turn.catch(() => {});
        return turn;
      });
      const cleanup = async (event: BuligEvent): Promise<void> => {
        try {
          const repoPath = resolve(str(event.payload, 'repoPath'));
          const branch = str(event.payload, 'branch');
          if (!event.jobId) throw new StepError('worktree.cleanup.requested needs a job');
          const cwd = join(repoPath, '.worktrees', event.jobId);
          assertPlainWorktree(repoPath, cwd);
          if (existsSync(cwd)) must('git worktree remove', await runGit(repoPath, ['worktree', 'remove', '--force', cwd]));
          else await runGit(repoPath, ['worktree', 'prune']);
          await forgetGitDir(cwd);
          if (!['main', 'master', 'HEAD'].includes(branch)) await runGit(repoPath, ['branch', '-D', branch]); // already gone is fine
          ctx.emit('worktree.cleaned', { cwd, branch }, event.jobId);
        } catch (err) {
          ctx.emit('worktree.cleanup.failed', { error: message(err) }, event.jobId);
        }
      };

      /**
       * The base branch tip as a full commit id, taken from the remote itself at the time of the push. After a stage has run, every short
       * name (origin/HEAD, origin/main, a tag or branch called that) is something the stage can write, and rev-parse would pick it
       * before refs/remotes/. So the answer comes from `ls-remote` with a fully qualified ref name, the object is fetched by that same
       * name, and only the id is used from there on. Undefined when no base can be named: the door then screens every commit.
       */
      const remoteBase = async (pin: GitPin, upTo = tries): Promise<string | undefined> => {
        if (!(await hasOrigin(pin))) return undefined;
        const wanted: string[] = [];
        if (cfg.baseBranch) wanted.push(`refs/heads/${cfg.baseBranch}`);
        else {
          const sym = must('git ls-remote', await again(() => runGit(pin, ['ls-remote', '--symref', 'origin', 'HEAD'], true), undefined, upTo));
          const m = /^ref: (refs\/heads\/\S+)\tHEAD$/m.exec(sym);
          if (m) wanted.push(m[1]!);
          wanted.push('refs/heads/main', 'refs/heads/master');
        }
        for (const ref of wanted) {
          const listed = must('git ls-remote', await again(() => runGit(pin, ['ls-remote', 'origin', ref], true), undefined, upTo));
          const sha = listed.split('\n').find((l) => l.endsWith(`\t${ref}`))?.split('\t')[0];
          if (!sha || !/^[0-9a-f]{40,64}$/.test(sha)) continue;
          // The empty refmap keeps git from moving refs/remotes/origin/* too: two jobs in one repository would trip over that ref's lock.
          must('git fetch', await again(() => runGit(pin, ['fetch', '--refmap=', 'origin', ref], true), undefined, upTo));
          if ((await runGit(pin, ['cat-file', '-e', `${sha}^{commit}`])).code !== 0) {
            throw new StepError(`the base branch moved while it was being read (${sha.slice(0, 7)} is not here)`);
          }
          return sha;
        }
        if (cfg.baseBranch) throw new StepError(`the configured baseBranch "${cfg.baseBranch}" was not found on origin`);
        return undefined;
      };

      /**
       * The base branch tip the reviewer's diff is measured against. With an origin it comes from the remote itself (see remoteBase), so
       * a name a stage wrote does not move it. The read gets at least 7 tries, about two minutes of them by default: a job
       * that fails here loses work that was paid for. Without an origin there is no PR, and the local base branch is used by name.
       */
      const baseTip = async (pin: GitPin): Promise<string | undefined> => ((await hasOrigin(pin)) ? remoteBase(pin, Math.max(tries, 7)) : resolveBase(pin, false));

      // Where the commit `rev` left the base branch. The reviewer diffs against it, so a history with more than one such commit is refused:
      // a diff from one of them can leave a change out.
      const baseOf = async (pin: GitPin, tip: string | undefined, rev: string): Promise<string> => {
        if (!tip) return EMPTY_TREE; // the diff is then everything
        const r = await runGit(pin, ['merge-base', '--all', rev, tip]);
        if (r.code === 1 && !r.stdout.trim()) return EMPTY_TREE; // no shared history
        const shared = must('git merge-base', r).split(/\s+/);
        if (shared.length !== 1) throw new StepError('the job branch and its base have more than one merge base, so there is no one diff to review');
        return shared[0]!;
      };

      // Everything the stages left on disk goes into commits now, before the independent review, so the
      // reviewer judges a fixed commit and the PR can be checked against it.
      //
      // Only files the approved plan named may go in. The check is here, in the github plugin, which runs outside
      // the Claude sandbox, so no stage can talk its way past it. Files are staged by name, never with `add -A`.
      ctx.on('commit.requested', async (event: BuligEvent) => {
        let screenNote: ScreenNote | undefined;
        try {
          const cwd = str(event.payload, 'cwd');
          const message = str(event.payload, 'message');
          // One commit per stage attempt (ADR 0010). The commit carries the attempt's id as a trailer, and a request whose attempt
          // already has a commit gets that commit back instead of a second one. The check reads git, so it holds across a restart.
          // The id is checked before anything else, the folder included: a bad request is refused for what it is.
          const stageId = (event.payload as { stageId?: unknown }).stageId;
          if (stageId !== undefined && (typeof stageId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(stageId))) throw new StepError('commit.requested has a stageId that is not a plain id');
          const pin = await jobPin(cwd);
          const trailer = stageId === undefined ? undefined : `${STAGE_TRAILER}: ${stageId}`;
          const rules = readScopeRules(event.payload, cwd);
          // Outside the approved scope: not a repo path, or matched by neither the scope nor the always-allowed list.
          const isOutside = (path: string) => !isRepoPath(path) || !(matchesScope(path, rules.scope) || matchesScope(path, rules.allow));
          if (trailer) {
            const done = await runGit(pin, ['log', '--fixed-strings', `--grep=${trailer}`, '--format=%H', '-n', '1']);
            const earlier = done.code === 0 ? done.stdout.trim() : '';
            if (earlier) {
              ctx.log.warn(`github: stage attempt ${stageId} already has commit ${earlier.slice(0, 7)}, so no second commit was made`);
              // Judged the way a new commit is, from the files that commit holds, so a warn-mode run that is repeated still reports them.
              const held = await runGit(pin, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '--no-renames', '-z', earlier]);
              if (held.code !== 0) throw new StepError(`git diff-tree failed (exit ${held.code}): ${clipText((held.stderr || held.stdout).trim(), 500)}`);
              const outside = held.stdout.split('\0').filter((x) => x && isOutside(x));
              if (outside.length && rules.mode === 'enforce') {
                throw Object.assign(new StepError(`commit ${earlier.slice(0, 7)} holds files outside the approved scope: ${listed(outside)}`), { outOfScope: outside });
              }
              ctx.emit('commit.done', { sha: earlier, base: await baseOf(pin, await baseTip(pin), earlier), ...(outside.length && { outOfScope: outside }) }, event.jobId);
              return;
            }
          }
          // Read first: it can wait for the network, and nothing may come between the checks below and the commit.
          const tip = await baseTip(pin);
          const status = await runGit(pin, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
          if (status.code !== 0) throw new StepError(`git status failed (exit ${status.code}): ${clipText((status.stderr || status.stdout).trim(), 500)}`);
          const changed = parseStatusZ(status.stdout);

          const outside: string[] = [];
          const links: string[] = [];
          for (const path of changed) {
            // The symlink check runs at any depth and for any characters in a name (an invisible one makes a path
            // not a repo path, but a symlink with such a name must still be refused); only the scope match has a cap.
            const link = hasPlainParts(path) ? symlinkOnPath(cwd, path) : undefined;
            if (link) links.push(path);
            else if (isOutside(path)) outside.push(path);
          }
          if (links.length) {
            throw Object.assign(new StepError(`a symlink is never committed: ${listed(links)}`), { outOfScope: [...new Set([...links, ...outside])].sort() });
          }
          if (outside.length && rules.mode === 'enforce') {
            throw Object.assign(new StepError(`files outside the approved scope, so nothing was committed: ${listed(outside)}`), { outOfScope: outside });
          }
          if (outside.length) ctx.log.warn(`github: scopeMode is warn; committing files outside the approved scope: ${listed(outside)}`);

          // The door, before anything is staged: the message, the branch and the work about to be committed, read by git through a scratch index.
          const headNow = await runGit(pin, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
          const branchNow = await runGit(pin, ['rev-parse', '--abbrev-ref', 'HEAD']);
          screenNote = door(
            await screenCommit(pin, headNow.code === 0 ? headNow.stdout.trim() : undefined, message, branchNow.code === 0 ? branchNow.stdout.trim() : undefined, held(), { bin: git, ...(deps.screen && { fn: deps.screen }) }),
            'Nothing was committed.',
          );

          // Checked here so that a history already out of order is refused before anything is committed. The base itself is worked out from
          // the commit made below, and checked again: a merge the stage left half done gives that commit a second parent.
          if (headNow.code === 0) await baseOf(pin, tip, headNow.stdout.trim());

          if (changed.length) {
            // Paths still on disk are added. Paths that are gone (a deletion, or the old end of a rename) are
            // removed from the index; `add` would refuse a name that no longer exists anywhere.
            const present = changed.filter((x) => lstatOrNull(join(cwd, x)));
            const gone = changed.filter((x) => !present.includes(x));
            for (let i = 0; i < present.length; i += 500) {
              must('git add', await runGit(pin, ['--literal-pathspecs', 'add', '-A', '--', ...present.slice(i, i + 500)]));
            }
            for (let i = 0; i < gone.length; i += 500) {
              must('git rm', await runGit(pin, ['--literal-pathspecs', 'rm', '-q', '--cached', '--ignore-unmatch', '--', ...gone.slice(i, i + 500)]));
            }
            // Belt and braces: the index must hold exactly what was checked.
            const cached = await runGit(pin, ['diff', '--cached', '--name-only', '-z']);
            const extra = cached.stdout.split('\0').filter((x) => x && !changed.includes(x));
            if (cached.code !== 0 || extra.length) {
              await runGit(pin, ['reset', '-q']);
              throw new StepError(`the index held files that were never checked (${listed(extra)}), so nothing was committed`);
            }
            must('git commit', await runGit(pin, [...IDENTITY, 'commit', '-m', trailer ? `${message}\n\n${trailer}` : message]));
          }
          const sha = must('git rev-parse', await runGit(pin, ['rev-parse', 'HEAD']));
          ctx.emit('commit.done', { sha, base: await baseOf(pin, tip, sha), ...(outside.length && { outOfScope: outside }), ...(screenNote && { screen: screenNote }) }, event.jobId);
        } catch (err) {
          const outOfScope = (err as { outOfScope?: string[] }).outOfScope;
          const refused = (err as { screen?: ScreenNote }).screen;
          ctx.emit('commit.failed', { error: message(err), ...(outOfScope && { outOfScope }), ...(refused && { screen: refused }) }, event.jobId);
        }
      });

      // Before each test stage: merge the latest base into the job branch, so the test sees what CI will see (CI runs on the PR merged
      // with its base). The same fetch and the same base as the worktree step. A merge commit adds no file of the job's own: the scope
      // guard reads only what is uncommitted, and the reviewer's diff and a worker's patch start from merge-base(HEAD, base), which
      // after this merge is the base tip itself, so both still hold only the job's files.
      ctx.on('sync.requested', async (event: BuligEvent) => {
        try {
          const cwd = str(event.payload, 'cwd');
          if (!existsSync(cwd)) throw new StepError('the job worktree is gone');
          const pin = await jobPin(cwd);
          // No remote, nothing to catch up with: the worktree step started from the local base, and there is no PR to run CI on.
          if (!(await hasOrigin(pin))) {
            ctx.emit('sync.done', { merged: false }, event.jobId);
            return;
          }
          must('git fetch', await again(() => runGit(pin, ['fetch', 'origin'], true)));
          const ref = await resolveBase(pin, true);
          if (!ref) throw new StepError('could not find a base branch (tried origin/HEAD, origin/main, origin/master, main, master)');
          const base = must('git rev-parse', await runGit(pin, ['rev-parse', '--verify', `${ref}^{commit}`]));
          const inside = await runGit(pin, ['merge-base', '--is-ancestor', base, 'HEAD']);
          if (inside.code === 0) {
            ctx.emit('sync.done', { merged: false, base }, event.jobId);
            return;
          }
          if (inside.code !== 1) must('git merge-base', inside);
          const dirty = must('git status', await runGit(pin, ['status', '--porcelain', '--untracked-files=all']));
          if (dirty) throw new StepError('the worktree has changes that were never committed, so the latest base was not merged in');
          // The commit, not the ref: another job's fetch may move the ref in between. The message still names the branch.
          const merge = await runGit(pin, [...IDENTITY, 'merge', '--no-ff', '--no-edit', '--no-stat', '-m', `Merge ${ref} (${base.slice(0, 7)}) into the job branch`, base]);
          if (merge.code !== 0) {
            const unmerged = await runGit(pin, ['diff', '--name-only', '--diff-filter=U', '-z']);
            const conflicts = unmerged.code === 0 ? unmerged.stdout.split('\0').filter(Boolean) : [];
            // Put the worktree back as it was, so a failed job leaves its branch where the last stage committed it.
            const midMerge = (await runGit(pin, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])).code === 0;
            const aborted = midMerge ? await runGit(pin, ['merge', '--abort']) : undefined;
            const notAborted = aborted && aborted.code !== 0 ? ` (and git merge --abort failed: ${clipText((aborted.stderr || aborted.stdout).trim(), 200)})` : '';
            const why = conflicts.length
              ? `merging ${ref} (${base.slice(0, 7)}) into the job branch conflicts in ${listed(conflicts)}${notAborted}`
              : `git merge failed (exit ${merge.code}): ${clipText((merge.stderr || merge.stdout).trim(), 500)}${notAborted}`;
            ctx.emit('sync.failed', { error: why, ...(conflicts.length && { conflicts }) }, event.jobId);
            return;
          }
          const sha = must('git rev-parse', await runGit(pin, ['rev-parse', 'HEAD']));
          ctx.emit('sync.done', { merged: true, sha, base }, event.jobId);
        } catch (err) {
          ctx.emit('sync.failed', { error: message(err) }, event.jobId);
        }
      });

      /**
       * What the reviewed commit changes, against the base it will merge into, held to the list the person approved (ADR 0029). The
       * commit step reads only what is uncommitted, so a commit an edit stage made itself is seen here and not there. It reads what
       * origin holds, after the push, in a new repository of its own: the job's git directory is the stage's to write, and git does not
       * check an object there against its id, while a fetch works out the id of everything it receives. It reports and refuses nothing:
       * the merge card shows it. Undefined when there is no list or git cannot say, so the card claims nothing.
       */
      const scopeReport = async (pin: GitPin, payload: unknown, base: string, reviewed: string) => {
        // The worktree is not looked at: a link in the PR shows by its mode below, and is named there rather than ending the report.
        let rules: ReturnType<typeof readScopeRules>;
        try {
          rules = readScopeRules(payload, undefined);
        } catch {
          return undefined;
        }
        let fresh: string | undefined;
        try {
          const url = must('git config', await runGit(pin, ['config', '--get', 'remote.origin.url']));
          fresh = await mkdtemp(join(tmpdir(), 'bulig-scope-'));
          const own = fresh;
          must('git init', await runGit(own, ['init', '--quiet', '--bare', '--template=', '.']));
          // Names and modes are all the list needs, so no file content is asked for.
          must('git fetch', await again(() => runGit(own, ['fetch', '--quiet', '--no-tags', '--filter=blob:none', url, base, reviewed], true)));
          // The stage shapes the history. With two merge bases git compares with one of them, and a file put back to that one's version would not show.
          const shared = must('git merge-base', await runGit(own, ['merge-base', '--all', base, reviewed])).split(/\s+/);
          if (shared.length !== 1) throw new StepError('the PR and its base have more than one merge base');
          const diff = await runGit(own, ['diff', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', '-z', shared[0]!, reviewed, '--']);
          if (diff.code !== 0) throw new StepError(`git diff failed: ${clipText(diff.stderr.trim(), 200)}`);
          const matches = (path: string, list: string[]) => isRepoPath(path) && matchesScope(path, list);
          const changed = parseRawDiffZ(diff.stdout);
          if (!changed) throw new StepError('git listed a change in a form that is not known');
          // The commit step never commits a symlink or a submodule link, so one in the PR is outside whatever the lists say.
          const isLink = (c: Changed) => c.mode === '120000' || c.mode === '160000';
          const unlisted = changed.filter((c) => isLink(c) || !matches(c.path, rules.scope));
          const outside = unlisted.filter((c) => isLink(c) || !matches(c.path, rules.allow)).map((c) => c.path);
          return { outside: outside.slice(0, 50), outsideCount: outside.length, allowed: unlisted.length - outside.length };
        } catch (err) {
          ctx.log.warn(`github: the PR's files were not held to the approved list, so the merge card claims nothing about them: ${message(err)}`);
          return undefined;
        } finally {
          if (fresh) await rm(fresh, { recursive: true, force: true }).catch(() => {});
        }
      };

      ctx.on('pr.requested', async (event: BuligEvent) => {
        // The branch this request has put on origin. Set only once the push succeeded: from then on a failure leaves work on GitHub.
        let pushed: string | undefined;
        try {
          const cwd = str(event.payload, 'cwd');
          const branch = str(event.payload, 'branch');
          const title = str(event.payload, 'title');
          const body = (event.payload as { body?: unknown }).body;
          // Only the commit the reviewer saw may go out. Anything else means the code changed after the review.
          const reviewed = str(event.payload, 'expectSha');
          const short = (sha: string) => sha.slice(0, 7);
          const pin = await jobPin(cwd);
          const head = must('git rev-parse', await runGit(pin, ['rev-parse', 'HEAD']));
          if (head !== reviewed) {
            throw new StepError(`HEAD is ${short(head)} but the reviewed commit is ${short(reviewed)}, so no PR was opened`);
          }
          const dirty = must('git status', await runGit(pin, ['status', '--porcelain']));
          if (dirty) throw new StepError('the worktree has changes that were never committed or reviewed, so no PR was opened');
          // What is pushed is the reviewed commit and nothing else, so the branch ref must be that commit: a stage that committed on the
          // branch and then moved HEAD elsewhere (a detached HEAD at a clean commit) leaves the branch holding commits nobody screened.
          const tip = await runGit(pin, ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]);
          if (tip.code !== 0 || tip.stdout.trim() !== reviewed) {
            throw new StepError(`the branch ${tip.code === 0 ? `is at ${short(tip.stdout.trim())}` : 'does not exist here'} but the reviewed commit is ${short(reviewed)}, so nothing was pushed and no PR was opened`);
          }
          // The base is the remote's own answer, as a commit id, read now (see remoteBase). No short name is looked up after the stage.
          const base = await remoteBase(pin);
          // The door, before the push: the branch name, the title, the body, and every commit `reviewed` holds that the base does not,
          // each by itself. Only the two commit ids go in; HEAD is not read.
          const screenNote = door(
            await screenPush(pin, reviewed, base, branch, title, typeof body === 'string' ? body : '', held(), { bin: git, ...(deps.screen && { fn: deps.screen }) }),
            'Nothing was pushed and no PR was opened.',
          );
          // followTags off: a tag the stage made, with its message, must not ride along if the operator's own config would send tags.
          must('git push', await again(() => runGit(pin, ['-c', 'push.followTags=false', '-c', NO_SUBMODULE_PUSH, 'push', 'origin', `${reviewed}:refs/heads/${branch}`], true)));
          pushed = branch;
          await runGit(pin, ['branch', '--set-upstream-to', `origin/${branch}`, branch]); // for people who use the folder; the push does not depend on it
          const create = ['pr', 'create', '--title', title, '--body', typeof body === 'string' ? body : '', '--head', branch];
          if (cfg.baseBranch) create.push('--base', cfg.baseBranch);
          let made = await again(() => runGh(pin, (event.payload as { draft?: unknown }).draft === true ? [...create, '--draft'] : create));
          // Draft PRs need a paid plan on a private repository. Without one the PR opens as a normal one; its title says what it is.
          if (made.code !== 0 && /draft pull requests are not supported/i.test(made.stderr + made.stdout)) made = await again(() => runGh(pin, create));
          // If an earlier try actually made the PR, gh says so and prints its URL. Use that one.
          const reused = made.code !== 0 && /already exists/i.test(made.stderr + made.stdout);
          const out = reused ? made.stderr + made.stdout : must('gh pr create', made);
          const url = out.split('\n').map((l) => l.trim()).filter((l) => /^https?:\/\//.test(l)).pop();
          if (!url) throw new StepError(`gh pr create did not print a PR URL: ${clipText(out, 200)}`);
          const view = JSON.parse(must('gh pr view', await again(() => runGh(pin, ['pr', 'view', url, '--json', 'number,headRefOid,url'])))) as {
            number: number;
            headRefOid: string;
            url: string;
          };
          if (view.headRefOid !== reviewed) {
            throw new StepError(`the PR head is ${short(view.headRefOid)} but the reviewed commit is ${short(reviewed)}`);
          }
          const scopeCheck = base === undefined ? undefined : await scopeReport(pin, event.payload, base, reviewed);
          // A PR from an earlier round still holds that round's review, which would speak for code it never saw. This body went through the
          // door above. Not `gh pr edit`: old versions of gh fail in it over project boards, whatever is being edited.
          if (reused && typeof body === 'string' && body) {
            must('gh api (update the PR text)', await again(() => runGh(pin, ['api', '--method', 'PATCH', `repos/{owner}/{repo}/pulls/${Number(view.number)}`, '--raw-field', `body=${body}`, '--silent'])));
          }
          ctx.emit('pr.opened', { url: view.url || url, number: view.number, headSha: view.headRefOid, ...((event.payload as { draft?: unknown }).draft === true && { draft: true }), ...(screenNote && { screen: screenNote }), ...(scopeCheck && { scopeCheck }) }, event.jobId);
        } catch (err) {
          const refused = (err as { screen?: ScreenNote }).screen;
          // The branch comes first: the channels show only the start of an error.
          const error = pushed === undefined ? message(err) : `branch ${pushed} was pushed to origin, but the PR step failed: ${message(err)}`;
          ctx.emit('pr.failed', { error, ...(refused && { screen: refused }) }, event.jobId);
        }
      });

      /** After a merge: drop the worktree and the branch, locally and on origin. Missing pieces are fine. */
      const tidy = async (cwd: string | GitPin, worktree: string, branch: string | undefined, base: string | undefined): Promise<void> => {
        // A job worktree's repository is its pin's common directory; a repository asks git.
        const common = typeof cwd === 'string' ? await runGit(cwd, ['rev-parse', '--path-format=absolute', '--git-common-dir']) : undefined;
        const repoPath = typeof cwd !== 'string' ? dirname(cwd.commonDir) : common!.code === 0 ? dirname(common!.stdout.trim()) : undefined;
        if (!repoPath || !existsSync(repoPath)) return;
        try {
          assertPlainWorktree(repoPath, worktree);
          await runGit(repoPath, ['worktree', 'remove', '--force', worktree]);
          if (!existsSync(worktree)) await forgetGitDir(worktree);
        } catch (err) {
          ctx.log.warn(`github: left the worktree alone: ${message(err)}`);
        }
        // Never delete the branch the PR merged into, whatever the worktree says it is on.
        if (branch && branch !== 'HEAD' && branch !== base) {
          await runGit(repoPath, ['branch', '-D', branch]);
          await runGit(repoPath, ['-c', NO_SUBMODULE_PUSH, 'push', 'origin', '--delete', branch], true); // already gone is fine
        }
        await runGit(repoPath, ['fetch', '--prune'], true);
      };

      // A merge request may wait for checks. The wait of each job can be ended at once: when the job is cancelled or
      // fails (the same signal the worker acts on), or when the plugin stops.
      const waits = new Map<string, AbortController>();
      stoppers.add(() => {
        for (const w of waits.values()) w.abort();
      });
      ctx.on('job.status', (event: BuligEvent) => {
        const to = (event.payload as { to?: string } | null)?.to;
        if (event.jobId && (to === 'cancelled' || to === 'failed' || to === 'done')) waits.get(event.jobId)?.abort();
      });
      // The checks of one commit (headSha is in the URL, so they cannot be another commit's), read through `gh api`, which gh 2.45 has
      // (it has no `gh pr checks --json`). Each page prints one line: [total_count, [rows]]. A failed call or a line not in that shape
      // is a bad read, tried again only when it looks temporary. Fewer rows than GitHub's total_count means a page went missing: a
      // missing page could hold the failing check, so that read is incomplete and never judged.
      type Read<T> = { list: T[] } | { error: string } | { incomplete: string };
      const readList = async <T,>(cwd: string | GitPin, headSha: string, path: string, field: string, keep: string, signal: AbortSignal): Promise<Read<T>> => {
        let got: { list: T[]; total: number } | undefined;
        const r = await again(async () => {
          got = undefined;
          const out = await runGh(cwd, ['api', '--paginate', path, '--jq', `[.total_count, [.${field}[] | {${keep}}]]`], signal);
          if (out.code !== 0) return out;
          try {
            const pages = out.stdout.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as unknown);
            const ok = pages.length > 0 && pages.every((pg) => Array.isArray(pg) && pg.length === 2 && Number.isInteger(pg[0]) && Array.isArray(pg[1]) && pg[1].every((x) => x !== null && typeof x === 'object' && !Array.isArray(x)));
            if (ok) {
              const typed = pages as [number, T[]][];
              got = { list: typed.flatMap((pg) => pg[1]), total: Math.max(...typed.map((pg) => pg[0])) };
            }
          } catch {
            // not JSON: reported below
          }
          return out;
        }, signal);
        if (got && got.list.length < got.total) return { incomplete: `GitHub reported ${got.total} ${field.replace('_', ' ')} for ${headSha.slice(0, 7)} but only ${got.list.length} were read` };
        if (got) return { list: got.list };
        return { error: clipText((r.stderr || r.stdout).trim() || `gh api ${path} printed no ${field}`, 300) };
      };
      const readChecks = async (cwd: string | GitPin, headSha: string, signal: AbortSignal): Promise<Read<Check>> => {
        if (!/^[0-9a-f]{40}$/.test(headSha)) return { error: `the head ${JSON.stringify(headSha)} is not a full commit SHA` };
        const runs = await readList<CheckRunEntry>(cwd, headSha, `repos/{owner}/{repo}/commits/${headSha}/check-runs?filter=latest&per_page=100`, 'check_runs', 'name, status, conclusion, details_url', signal);
        if (!('list' in runs)) return runs;
        const statuses = await readList<StatusEntry>(cwd, headSha, `repos/{owner}/{repo}/commits/${headSha}/status?per_page=100`, 'statuses', 'context, state, target_url', signal);
        if (!('list' in statuses)) return statuses;
        return { list: checksFromApi(runs.list, statuses.list) };
      };

      /**
       * Wait for one commit's checks to finish, the one loop both the checks step and the merge step use. Each round asks `gate` first
       * (is the PR still the one we mean); a gate that says no has already answered for itself. Pending checks are looked at again every
       * checksPollMs, up to checksWaitMs. A head with no checks yet is waited on for `graceMs` before it counts as having none. An
       * incomplete read is never judged: with `pollIncomplete` it is read again on the next round (and is an error once the wait runs
       * out), otherwise it ends the wait at once. The same goes for a read that still fails in a way that looks temporary after its tries:
       * a network drop longer than the tries does not end a wait that has minutes left.
       */
      const awaitChecks = async (o: {
        cwd: string | GitPin;
        headSha: string;
        signal: AbortSignal;
        over: () => Promise<boolean>;
        gate: () => Promise<boolean>;
        graceMs: number;
        pollIncomplete: boolean;
      }): Promise<ChecksOutcome> => {
        const started = Date.now();
        const deadline = started + checksWaitMs;
        for (;;) {
          if (await o.over()) return { outcome: 'stopped' };
          const readLater = (error: string) => o.pollIncomplete && TRANSIENT.test(error);
          let gateError: string | undefined;
          try {
            if (!(await o.gate())) return { outcome: 'stopped' };
          } catch (err) {
            if (!readLater(message(err))) throw err;
            gateError = message(err);
          }
          const askedAt = Date.now();
          // The checks are not read on a round whose gate could not be: nobody knows yet that the PR is still the one we mean.
          const got = gateError === undefined ? await readChecks(o.cwd, o.headSha, o.signal) : { error: gateError };
          let waitingOn: { pending: string[] } | { incomplete: string } | { unread: string } | 'nochecks';
          if ('error' in got) {
            if (await o.over()) return { outcome: 'stopped' };
            if (!readLater(got.error)) return { outcome: 'error', error: got.error };
            waitingOn = { unread: got.error };
          } else if ('incomplete' in got) {
            if (await o.over()) return { outcome: 'stopped' };
            if (!o.pollIncomplete) return { outcome: 'incomplete', detail: got.incomplete };
            waitingOn = { incomplete: got.incomplete };
          } else if (got.list.length === 0) {
            // Only a read asked for after the grace counts: an empty list from before it says nothing about the head now, however late it came.
            if (askedAt - started >= o.graceMs) return cfg.allowNoChecks ? { outcome: 'passed', count: 0 } : { outcome: 'nochecks' };
            waitingOn = 'nochecks';
          } else {
            const { failing, pending } = judgeChecks(got.list);
            if (failing.length) {
              const named = got.list.filter((c) => failing.includes(c.name ?? '(unnamed)')).map((c) => ({ name: c.name ?? '(unnamed)', ...(c.link && { link: c.link }) }));
              return { outcome: 'failing', failing, named };
            }
            if (pending.length === 0) {
              // A skipped or neutral check does not fail the merge, and it tested nothing, so the card is told how many there were.
              const skipped = got.list.filter((c) => c.bucket === 'skipping').length;
              return { outcome: 'passed', count: got.list.length, ...(skipped && { skipped }) };
            }
            waitingOn = { pending };
          }
          const left = deadline - Date.now();
          if (left <= 0) {
            if (waitingOn === 'nochecks') return cfg.allowNoChecks ? { outcome: 'passed', count: 0 } : { outcome: 'nochecks' };
            if ('incomplete' in waitingOn) return { outcome: 'incomplete', detail: waitingOn.incomplete };
            if ('unread' in waitingOn) return { outcome: 'error', error: waitingOn.unread };
            return { outcome: 'pending', pending: waitingOn.pending, minutes: Number((checksWaitMs / 60_000).toFixed(1)) };
          }
          await nap(Math.min(checksPollMs, left), o.signal);
        }
      };
      const NO_CHECKS = 'the PR has no checks and allowNoChecks is off. Turn it on or add a check, then run the job again.';

      // After the PR step, before anyone is asked to approve the merge: wait for the checks of the PR head. A failing check goes back to
      // the build stage (the pipeline decides), so the merge card only ever goes out on a PR whose checks passed.
      ctx.on('checks.requested', async (event: BuligEvent) => {
        const failed = (kind: 'failing' | 'pending' | 'nochecks' | 'error', reason: string, failing?: NamedCheck[]) =>
          ctx.emit('checks.failed', { kind, reason, ...(failing?.length && { failing }) }, event.jobId);
        const wait = new AbortController();
        if (event.jobId) waits.set(event.jobId, wait);
        // The job ended while we waited, or the plugin is stopping: say nothing. A stop leaves the stage running, so a restart waits again.
        const over = async () => {
          const status = event.jobId ? (await ctx.jobs.get(event.jobId))?.status : undefined;
          return wait.signal.aborted || status === 'cancelled' || status === 'failed' || status === 'done';
        };
        try {
          const worktree = str(event.payload, 'cwd');
          const number = num(event.payload, 'number');
          const headSha = str(event.payload, 'headSha');
          const n = String(number);
          let cwd: string | GitPin;
          try {
            cwd = existsSync(worktree) ? await jobPin(worktree) : basename(dirname(worktree)) === '.worktrees' ? dirname(dirname(worktree)) : worktree;
          } catch (err) {
            return failed('error', message(err));
          }
          // The PR must still be at the head the job pushed. A merged PR (someone merged it by hand) still has checks worth reading:
          // the merge step then sees it merged and counts the job done.
          const gate = async (): Promise<boolean> => {
            const view = JSON.parse(must('gh pr view', await again(() => runGh(cwd, ['pr', 'view', n, '--json', 'headRefOid,state'], wait.signal), wait.signal))) as { headRefOid: string; state: string };
            if (view.state !== 'OPEN' && view.state !== 'MERGED') {
              failed('error', view.state === 'CLOSED' ? `PR #${number} was closed without being merged` : `PR #${number} is ${view.state}, not open`);
              return false;
            }
            if (view.headRefOid !== headSha) {
              failed('error', `PR head moved: the job pushed ${headSha.slice(0, 7)} but it is now ${view.headRefOid.slice(0, 7)}`);
              return false;
            }
            return true;
          };
          const got = await awaitChecks({ cwd, headSha, signal: wait.signal, over, gate, graceMs: checksGraceMs, pollIncomplete: true });
          switch (got.outcome) {
            case 'stopped':
              return;
            case 'passed':
              if (await over()) return;
              ctx.emit('checks.passed', { count: got.count, ...(got.skipped && { skipped: got.skipped }) }, event.jobId);
              return;
            case 'failing':
              return failed('failing', `checks failing: ${got.failing.join(', ')}`, got.named);
            case 'pending':
              return failed('pending', `checks still pending after ${got.minutes} minutes: ${got.pending.join(', ')}. Run the job again once they finish.`);
            case 'nochecks':
              return failed('nochecks', NO_CHECKS);
            case 'error':
              return failed('error', `could not read checks: ${got.error}`);
            case 'incomplete':
              return failed('error', `checks read incomplete: ${got.detail}`);
          }
        } catch (err) {
          if (!(await over().catch(() => false))) failed('error', message(err));
        } finally {
          if (event.jobId && waits.get(event.jobId) === wait) waits.delete(event.jobId);
        }
      });

      // The merge commit and base go on record for the deploy wait (ADR 0015). The merge has already happened, so a read that fails
      // only leaves them out: the pipeline then skips the deploy stage and says why. No signal: a cancel must not lose the merge.
      const mergedPayload = async (worktree: string | GitPin, number: number): Promise<{ number: number; mergeSha?: string; base?: string }> => {
        // The merge removed the job worktree: ask from the repo it hung off. A worktree still there is asked through its pin.
        const path = typeof worktree === 'string' ? worktree : worktree.workTree;
        const cwd = existsSync(path) ? worktree : basename(dirname(path)) === '.worktrees' ? dirname(dirname(path)) : path;
        const r = await again(() => runGh(cwd, ['pr', 'view', String(number), '--json', 'mergeCommit,baseRefName']));
        try {
          const v = JSON.parse(r.stdout) as { mergeCommit?: { oid?: unknown } | null; baseRefName?: unknown };
          const oid = v.mergeCommit?.oid;
          return {
            number,
            ...(typeof oid === 'string' && /^[0-9a-f]{40}$/.test(oid) && { mergeSha: oid }),
            ...(typeof v.baseRefName === 'string' && v.baseRefName && { base: v.baseRefName }),
          };
        } catch {
          ctx.log.warn(`github: could not read the merge commit of PR #${number}`, clipText((r.stderr || r.stdout).trim(), 200));
          return { number };
        }
      };

      ctx.on('deploy.requested', onDeployRequested({ ctx, runGh, again, nap, waits }));

      // After a person approved it: a revert PR for the merge, never merged by Bulig (ADR 0015). Code in revert.ts.
      ctx.on('revert.requested', onRevertRequested({ ctx, runGit, runGh, again: (call) => again(call), identity: IDENTITY, assertPlainWorktree, held, screen: deps.screen, bin: git }));

      ctx.on('merge.requested', async (event: BuligEvent) => {
        // Refused: the merge did not happen but asking again may work without anything changing. Failed: it never
        // will, or only a new commit or a new job can fix it, so do not ask again. Failing checks are failed, not refused.
        const refuse = (reason: string) => ctx.emit('merge.refused', { reason }, event.jobId);
        const giveUp = (reason: string, checks?: { name: string; link?: string }[]) =>
          ctx.emit('merge.failed', { reason, ...(checks?.length && { checks }) }, event.jobId);
        const wait = new AbortController();
        if (event.jobId) waits.set(event.jobId, wait);
        // The job ended while we waited, or the plugin is stopping: nothing more happens, and the approval is spent.
        const over = async () => {
          const status = event.jobId ? (await ctx.jobs.get(event.jobId))?.status : undefined;
          return wait.signal.aborted || status === 'cancelled' || status === 'failed' || status === 'done';
        };
        try {
          const worktree = str(event.payload, 'cwd');
          const number = num(event.payload, 'number');
          const headSha = str(event.payload, 'headSha');
          const n = String(number);
          const short = (sha: string) => sha.slice(0, 7);
          // After a crash the worktree may already be gone. Ask GitHub from the repo it hung off instead. A worktree still there is
          // reached through its pin, and one whose `.git` was changed is never merged from: that does not get better by asking again.
          let cwd: string | GitPin;
          try {
            cwd = existsSync(worktree) ? await jobPin(worktree) : basename(dirname(worktree)) === '.worktrees' ? dirname(dirname(worktree)) : worktree;
          } catch (err) {
            return giveUp(message(err));
          }
          let branch: string | undefined;
          let baseRef: string | undefined;

          // Looks at the PR itself. True means it is open and still at the approved commit.
          const gate = async (): Promise<boolean> => {
            const head = JSON.parse(must('gh pr view', await again(() => runGh(cwd, ['pr', 'view', n, '--json', 'headRefOid,state,baseRefName'], wait.signal), wait.signal))) as {
              headRefOid: string;
              state: string;
              baseRefName?: string;
            };
            baseRef = head.baseRefName;
            // Read the branch now, before anything changes it. The worktree may already be gone after a crash.
            const branchOut = typeof cwd !== 'string' && existsSync(worktree) ? await runGit(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']) : undefined;
            const given = (event.payload as { branch?: unknown }).branch;
            branch = typeof given === 'string' && given ? given : branchOut && branchOut.code === 0 ? branchOut.stdout.trim() : undefined;
            // A merge that already landed (a crash between the merge and our bookkeeping) is a success, not a new request.
            if (head.state === 'MERGED') {
              if (head.headRefOid !== headSha) {
                giveUp(`PR #${number} was merged at ${short(head.headRefOid)}, not the approved ${short(headSha)}`);
                return false;
              }
              await tidy(cwd, worktree, branch, head.baseRefName);
              ctx.emit('pr.merged', await mergedPayload(cwd, number), event.jobId);
              return false;
            }
            if (head.state !== 'OPEN') {
              giveUp(head.state === 'CLOSED' ? `PR #${number} was closed without being merged` : `PR #${number} is ${head.state}, not open`);
              return false;
            }
            if (head.headRefOid !== headSha) {
              // New commits landed after the review. They were never reviewed, so this job can't merge them.
              giveUp(`PR head moved: approved ${headSha.slice(0, 7)} but it is now ${head.headRefOid.slice(0, 7)}`);
              return false;
            }
            return true;
          };

          // The checks step already waited for these checks before the card went out. They are read again here, as a second line of
          // defence: a check can be re-run and fail between the card and the tap.
          const got = await awaitChecks({ cwd, headSha, signal: wait.signal, over, gate, graceMs: 0, pollIncomplete: false });
          switch (got.outcome) {
            case 'stopped':
              return;
            case 'error':
              return giveUp(`could not read checks: ${got.error}`);
            // Not judged and not merged. Asking again may read every page.
            case 'incomplete':
              return refuse(`checks read incomplete, not merging: ${got.detail}`);
            case 'nochecks':
              return giveUp(NO_CHECKS);
            case 'failing':
              return giveUp(`checks failing: ${got.failing.join(', ')}. Fix the failing check, then run the job again.`, got.named);
            case 'pending':
              return giveUp(`checks still pending after ${got.minutes} minutes: ${got.pending.join(', ')}. Run the job again once they finish.`);
            case 'passed':
              break;
          }
          if (await over()) return;

          // From a worktree, gh can merge and then fail to switch branches. Trust the PR state, not the exit code.
          // --match-head-commit pins the merge to the approved commit: a push that races the merge makes gh refuse.
          const merge = await runGh(cwd, ['pr', 'merge', n, '--squash', '--delete-branch', '--match-head-commit', headSha]);
          // It pins nothing when someone merged the PR by hand a moment earlier: gh then says "already merged" and exits 0. So the
          // commit that went in is read back whatever the exit code was.
          const readBack = await again(() => runGh(cwd, ['pr', 'view', n, '--json', 'headRefOid,state']));
          const after = readBack.code === 0 ? (JSON.parse(readBack.stdout) as { headRefOid: string; state: string }) : undefined;
          if (after?.state === 'MERGED' && after.headRefOid !== headSha) {
            return giveUp(`PR #${number} was merged at ${short(after.headRefOid)}, not the approved ${short(headSha)}`);
          }
          if (merge.code !== 0 && after?.state !== 'MERGED') {
            const why = `gh pr merge failed (exit ${merge.code}): ${clipText((merge.stderr || merge.stdout).trim(), 400)}`;
            // A conflict stays a conflict until someone changes the branch, so asking again would loop.
            return PERMANENT_MERGE_FAILURE.test(merge.stderr + merge.stdout) ? giveUp(why) : refuse(why);
          }
          // Asking again is safe: the gate above reads the PR first, and a merge that landed is not made twice.
          if (!after) return refuse(`merged, but could not read back which commit: ${clipText((readBack.stderr || readBack.stdout).trim(), 200)}`);
          if (after.state !== 'MERGED') return refuse(`gh said the merge went through, but PR #${number} still reads ${after.state}`);

          await tidy(cwd, worktree, branch, baseRef);
          ctx.emit('pr.merged', await mergedPayload(cwd, number), event.jobId);
        } catch (err) {
          // If the job cannot be read either (the store timed out), say the merge did not happen so the pipeline asks again, instead of leaving it waiting.
          if (!(await over().catch(() => false))) refuse(message(err));
        } finally {
          if (event.jobId && waits.get(event.jobId) === wait) waits.delete(event.jobId);
        }
      });
    },
  });
}

export default createGithub();

/** Keep .worktrees out of the repo's own `git status`, without editing a tracked file. */
function ignoreWorktrees(repoPath: string, r: ExecResult): void {
  if (r.code !== 0) return;
  const p = isAbsolute(r.stdout.trim()) ? r.stdout.trim() : join(repoPath, r.stdout.trim());
  const have = existsSync(p) ? readFileSync(p, 'utf8') : '';
  if (!have.split('\n').includes('.worktrees/')) appendFileSync(p, `${have && !have.endsWith('\n') ? '\n' : ''}.worktrees/\n`);
}
