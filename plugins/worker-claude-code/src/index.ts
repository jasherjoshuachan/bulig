import { spawn, type ChildProcess } from 'node:child_process';
import { constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { chmod, cp, lstat, mkdir, readdir, rename, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { open, opendir, type FileHandle } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { inspect } from 'node:util';
import { definePlugin, type BuligEvent } from '@bulig/plugin-sdk';
import { clipText, noFileMentions } from '@bulig/text';
import { MIN_SECRET_CHARS, blankSecrets, blankTokens, refusalError, screenLine } from '@bulig/secret-scan';
import { readCredential } from '@bulig/credentials';
import { changedPathsSince, checkGitPin, git, GitDirError, NoOriginError, pinGitDir, resolveBaseCommit, type GitPin } from '@bulig/git';

export { CREDENTIAL_NAMES, readCredential } from '@bulig/credentials';
export { droppedSourcesWarning, repoSettingsRefusal, splitSettingSources } from './repo-settings.ts';
import { droppedSourcesWarning, repoSettingsRefusal, splitSettingSources } from './repo-settings.ts';
export { ChangesError, MAX_CHANGE_BYTES, MAX_STAGE_COMMITS, addedLines, credentialSecrets, heldSecrets, screenStage, stageChanges, stageStart, uncheckedRefusal, type ScreenFn, type ScreenVerdict, type StageChanges, type StageStart } from './screen.ts';
import { DEFAULT_UPSTREAM, loginOf, newRunToken, proxiedEnv, startCredentialProxy, type CredentialProxy } from './proxy.ts';
import { heldSecrets, screenStage, stageChanges, stageStart, uncheckedRefusal, type ScreenFn, type ScreenVerdict, type StageChanges, type StageStart } from './screen.ts';
/** The shortest environment value blanked by its exact text. It lives in @bulig/secret-scan (ADR 0016) and is re-exported here as before. */
export { MIN_SECRET_CHARS } from '@bulig/secret-scan';
export { DEFAULT_UPSTREAM, LOGIN_VARS, MAX_PROXY_BODY_BYTES, OAUTH_BETA, PROXY_PATHS, betaFor, loginOf, newRunToken, proxiedEnv, sameToken, startCredentialProxy, upstreamHeaders, type CredentialProxy, type Login, type LoginKind, type ProxyOptions } from './proxy.ts';

export type StageMode = 'readonly' | 'edit';

export interface StageRequest {
  stage: string;
  prompt: string;
  model: string;
  mode: StageMode;
  cwd: string;
  /** The stage attempt this run is for (ADR 0010). When present, the run starts only while that attempt is the running one. */
  stageId?: string;
}

export interface WorkerConfig {
  claudeBin?: string;
  /** How long a stage may run, in ms, from 1 to 86400000 (a day). Past it the run is stopped and the stage fails. Default 1200000 (20 minutes). */
  timeoutMs?: number;
  /** Extra flags added to every run. A --setting-sources here keeps only `user`: a repository's own files are never loaded (ADR 0017 step 9). */
  extraArgs?: string[];
  /**
   * Names of environment variables to hand to Claude on top of the built-in list. This is how a
   * secret-looking variable (for example a cloud key for a Bedrock setup) is let through on purpose.
   * GH_TOKEN, GITHUB_TOKEN and BULIG_* can never be passed, even from here.
   */
  passEnv?: string[];
  /**
   * Extra hosts a sandboxed command may reach, on top of the npm registry. GitHub hosts are refused here:
   * an entry that names one is dropped.
   */
  allowDomains?: string[];
  /** On stop, how long a run gets after SIGTERM before it is killed with SIGKILL, in ms, from 0 to 3600000 (an hour). Default 10000. */
  stopGraceMs?: number;
  /**
   * Where stages come from. "direct" (the default) runs every stage.requested, as always. "gateway" is set by the CLI when worker-gateway
   * is on: the gateway decides which worker takes a stage, and this one runs only the stage.assigned events addressed to "local".
   */
  via?: 'direct' | 'gateway';
  /** The base branch the job's changed files are listed against (ADR 0012). Same meaning as the github plugin's baseBranch. Default: origin's own. */
  baseBranch?: string;
  /**
   * Install the repo's packages before each stage (ADR 0013). Default true. When a stage's folder has a package.json and a
   * package-lock.json and no up to date node_modules, the worker runs `npm ci --ignore-scripts` there once, before Claude starts.
   * Set false to leave installing to the stage.
   */
  installPackages?: boolean;
  /** How long that install may take, in ms, from 1 to 86400000 (a day). Past it the install is stopped, a warning is logged, and the stage runs anyway. Default 300000 (5 minutes). */
  installTimeoutMs?: number;
  /**
   * Canary values this worker planted (ADR 0017 point 5): screened for like the login and the passEnv values, and reported as `canary`.
   * Any value carrying the canary marker is refused anyway, so this is only needed for a canary without it.
   */
  canaries?: string[];
}

export const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const KILL_GRACE_MS = 3000;
/**
 * After a run's process closes, how long to wait for the rest of its process group to be gone after the SIGKILL sweep, before the
 * run's folders are removed anyway (and that is said in one line). SIGKILL cannot be ignored, so only a process stuck in the kernel
 * (uninterruptible I/O) takes this long.
 */
const GROUP_GONE_MS = 2000;
const STOP_GRACE_MS = 10_000;

/**
 * Tools a read-only stage may use without being asked. For Bash this list is not the limit: the stage runs in plan mode, where Claude
 * Code's own safety check also approves other commands, so a review runs the tests and small scripts (ADR 0017, "What a read-only stage
 * may run"). What holds those commands is the OS sandbox (sandboxSettings) and, on the server, the unit's own fence.
 *
 * Read has no path, so a stage can open its plan and its long outputs, which are outside its folder; READONLY_DENIED_TOOLS names what it
 * may not open. Glob and Grep carry the stage's folder (ADR 0017, "Where a stage's file tools may read"): on Claude Code 2.1.211 and
 * 2.1.245 a search from above a hidden path was filtered only when its folder was given by the real path, so a link, `/System/Volumes/Data`
 * or other letter case showed what is hidden. On 2.1.357 that search is filtered by any name, and there the bare Read still lets Glob and
 * Grep look outside the folder.
 */
export const READONLY_TOOLS = [
  'Read',
  'Glob(./**)',
  'Grep(./**)',
  'Bash(git status *)',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(git show *)',
  'Bash(ls *)',
  // The worker installs npm repositories itself (installPackages). A pnpm one is installed here, inside the sandbox, so its build scripts
  // are held too and the review can run the tests. Exactly this command: it follows the lockfile and takes no other option.
  'Bash(pnpm install --frozen-lockfile)',
];

/**
 * Tools an edit stage may use: git (no push) and the common test runners. No file-writing rule is here on purpose (ADR 0017, "Where a
 * stage's file tools may write"): `--permission-mode acceptEdits` already lets Claude's own file tools change files in the stage's
 * folder, and only there. An `Edit` or `Write` allow rule with no path allows that tool on any path, not only in the stage's folder.
 *
 * Read, Glob and Grep are the same (ADR 0017, "Where a stage's file tools may read"): with no path they reach every file the worker's
 * user can read, so they carry the stage's folder. They are still named, because Claude Code 2.1.211 offers Glob and Grep only to a run
 * whose allow list names them.
 */
export const EDIT_TOOLS = [
  'Read(./**)',
  'Glob(./**)',
  'Grep(./**)',
  'Bash(git status *)',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(git show *)',
  'Bash(git add *)',
  'Bash(git commit *)',
  'Bash(pnpm *)',
  'Bash(npm *)',
  'Bash(node *)',
  'Bash(npx vitest *)',
  'Bash(npx jest *)',
  // Playwright specs (jasher-portfolio, 19 Dec 2026). Only `test`: `npx playwright install` would download a browser, and the host is
  // not on the allowlist anyway; the worker's browser is installed on the machine (see the selfhost runbook skill).
  'Bash(npx playwright test)',
  'Bash(npx playwright test *)',
  'Bash(pytest *)',
  'Bash(python -m pytest *)',
  'Bash(bash scripts/verify.sh)',
  'Bash(ls *)',
];

/** Claude Code's tools that change files. */
export const FILE_WRITE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];

/**
 * Files an edit stage's file tools may never change, inside its folder included: the repository's `.claude` settings, and git's own
 * folder (in a linked worktree, the `.git` file that points at it). Claude Code refuses these itself on every version tried; the rules
 * keep that true if a later version stops. The patterns match these names at any depth under the stage's folder. Anything outside the folder already needs an
 * allow rule, and an edit stage has none (EDIT_TOOLS).
 */
export const EDIT_DENIED_FILES = ['.claude/**', '.git', '.git/**'].flatMap((p) => FILE_WRITE_TOOLS.map((t) => `${t}(${p})`));

/**
 * Credential files a stage may not read: the sandbox hides them from its commands, and Read deny rules from Claude's own file tools. Both
 * lists also get the real place of each one that is reached through a link (withReadsDenied).
 */
export const DENY_READ = ['~/.config/gh', '~/.ssh', '~/.git-credentials', '~/.netrc', '~/.gitconfig', '~/.config/git', '/run/credentials'];

/**
 * The deny rule that hides `path` (absolute, or under `~`) and all below it from Read. Glob and Grep keep to it as well, but on 2.1.211 and
 * 2.1.245 not when they search a parent folder by another name than its real path: there their allow rules hold them to the stage's
 * folder (READONLY_TOOLS, EDIT_TOOLS). An absolute path takes a second slash; with one it would mean the stage's folder.
 *
 * In an absolute path every character that means something in a rule or a rule list, and ASCII white space, becomes `?` (any one
 * character). Escaping them with a backslash is not enough: Claude Code 2.1.211, 2.1.245 and 2.1.357 did not hide folders named `a?b`,
 * `a\b` or `a), b` that way. Other white space becomes `*`: at the end of a path it is trimmed off the rule, and Grep's `?` is one byte.
 * So other folders beside it are denied too: those that differ only in such a character, and with a `*` any that fit around it.
 */
const readDenial = (path: string): string => `Read(${path.startsWith('~') ? path : `/${path.replace(/[\\[\](){}*?!#, \t-\r]/g, '?').replace(/\s/g, '*')}`})`;

/** Claude Code's own folder and state file under HOME: earlier runs' plans and transcripts, and on some hosts the login. */
const CLAUDE_HOME_FILES = ['~/.claude', '~/.claude.json'];
/**
 * What a read-only stage may not read in the folder made for its own run (CLAUDE_CONFIG_PREFIX). Not the whole folder: Claude Code saves
 * a command's long output (a large `git diff`) under `projects/` there and tells the model to read it back. Nothing in it is from another run.
 * `sessions` holds a live token for reaching the running session (`<pid>.key`, seen on 2.1.357).
 */
const RUN_CLAUDE_FILES = ['.credentials.json', '.claude.json', 'backups', 'sessions'];

/**
 * No stage reads the web (ADR 0017, "Web and live-check pages"). Leaving these off the allow lists was not enough: on 2.1.358 a read-only
 * stage could open any page and search, and an edit stage could open the documentation sites Claude Code approves by itself. Both tools
 * run outside the sandbox, so its network list does not hold them. A bare name takes the tool away, from sub-agents too.
 */
const WEB_TOOLS = ['WebFetch', 'WebSearch'];

/**
 * The only built-in tools a stage is offered (`--tools`), by kind (ADR 0017, "Web and live-check pages"). Without it Claude Code hands
 * every stage its whole set, and a tool it approves by itself needs no allow rule: on 2.1.358 a read-only stage listed the cloud agents of
 * the account Claude is signed in to with `RemoteTrigger`, which runs outside the sandbox. A list of what is offered also leaves out the
 * tools a later version adds. Sub-agents get no more than this. MCP servers an operator names with --mcp-config are not built in and stay.
 */
export const OFFERED_TOOLS = {
  readonly: ['Bash', 'Read', 'Glob', 'Grep', 'Task', 'TaskStop', 'ToolSearch'],
  edit: ['Bash', 'Read', 'Glob', 'Grep', 'Edit', 'Write', 'NotebookEdit', 'Task', 'TaskStop', 'ToolSearch'],
} as const;

/** Commands and file tools an edit stage must never use, even when a broader allow rule would cover them. */
export const EDIT_DENIED_TOOLS = ['Bash(git push*)', 'Bash(gh *)', 'Bash(curl *)', ...WEB_TOOLS, ...EDIT_DENIED_FILES, ...DENY_READ.map(readDenial)];

/** The web tools, and files a read-only stage may not read. Its Read rule has no path, so what it may not open is named here. `run` adds the paths that depend on the host (withReadsDenied). */
export const READONLY_DENIED_TOOLS = [...WEB_TOOLS, ...[...DENY_READ, ...CLAUDE_HOME_FILES].map(readDenial)];

// ----- the environment Claude runs in -----

/** Variables every run gets, when they are set. */
const ENV_ALLOW = new Set(['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'TERM', 'TMPDIR', 'SHELL']);
const ENV_ALLOW_PREFIXES = ['LC_'];
/** Claude Code's own settings travel by these prefixes. */
const CLAUDE_PREFIXES = ['ANTHROPIC_', 'CLAUDE_'];
/** The only secret-looking Claude variables that pass: the ways Claude Code logs in from the environment. */
const CLAUDE_AUTH = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']);
const SECRET_LOOKING = /TOKEN|SECRET|PASSWORD|KEY/i;
/** Never reach a Claude session, whatever passEnv says. */
const NEVER_PASS = /^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|BULIG_.*)$/;

/**
 * The environment for a Claude child. It starts empty and takes only what is allowed: a short list of
 * basics, Claude Code's own settings and login variables, and whatever the config names in passEnv.
 * The GitHub token and anything Bulig itself holds never go in.
 */
export function buildEnv(source: NodeJS.ProcessEnv, passEnv: readonly string[] = []): NodeJS.ProcessEnv {
  const extra = new Set(passEnv);
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || NEVER_PASS.test(name)) continue;
    const basic = ENV_ALLOW.has(name) || ENV_ALLOW_PREFIXES.some((p) => name.startsWith(p));
    const claude = CLAUDE_PREFIXES.some((p) => name.startsWith(p)) && (!SECRET_LOOKING.test(name) || CLAUDE_AUTH.has(name));
    if (basic || claude || extra.has(name)) out[name] = value;
  }
  return out;
}

/**
 * `buildEnv` plus the Claude login from systemd's credentials, for a host (the server) that keeps it in a file and not in the
 * environment. The token is read from `$CREDENTIALS_DIRECTORY/claude-token` into the returned environment only, and only when the
 * environment has no login of its own. `CREDENTIALS_DIRECTORY` itself is not on the allowlist, so the child never learns where
 * the other credentials (the database URL, the worker tokens) are.
 *
 * It also sets CLAUDE_CODE_DISABLE_FILE_MENTIONS, whatever the source says: Claude Code 2.1.299 and later then attach no file an `@path`
 * in the prompt names. Older versions ignore it (2.1.211 does), so buildArgs makes every `@` full-width as well
 * (docs/spikes/0017-at-mentions.md).
 *
 * And CLAUDE_CODE_DISABLE_AUTO_MEMORY, whatever the source and passEnv say: on every host Claude Code otherwise loads the per-project
 * `MEMORY.md` from its config folder, even with the setting sources off (ADR 0017 step 9).
 *
 * The result is what `run()` is given, not what the child gets: `run()` takes any login out of it (a host's own ANTHROPIC_API_KEY,
 * ANTHROPIC_AUTH_TOKEN or CLAUDE_CODE_OAUTH_TOKEN as much as the file's token), gives it to that run's credential proxy, and gives the
 * child the proxy's address and a run token instead (ADR 0017 point 6, proxy.ts).
 */
export function buildClaudeEnv(source: NodeJS.ProcessEnv, passEnv: readonly string[] = []): NodeJS.ProcessEnv {
  const env = buildEnv(source, passEnv);
  env.CLAUDE_CODE_DISABLE_FILE_MENTIONS = '1';
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';
  if (![...CLAUDE_AUTH].some((n) => env[n])) {
    const token = readCredential('claude-token', source);
    if (token) env.CLAUDE_CODE_OAUTH_TOKEN = token;
  }
  return env;
}

/**
 * Layer 2 of keeping an edit stage away from GitHub: the ambient credentials. HOME stays, because Claude Code
 * needs it to log in, and the signed-in gh and git's credential helper live under it. So gh gets an empty
 * config dir, git gets no global or system config and no credential helper, and nothing can prompt or ask
 * an agent for a password. `ghConfigDir` must be a fresh empty directory made for this one run.
 */
export function hardenEnv(env: NodeJS.ProcessEnv, ghConfigDir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (/^(GIT_|GH_|GITHUB_|SSH_|SSH$)/.test(name)) continue;
    out[name] = value;
  }
  return {
    ...out,
    GH_CONFIG_DIR: ghConfigDir,
    GH_PROMPT_DISABLED: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    // refs/replace/ and info/grafts are a stage's to write and are shared by every worktree: the reviewer must read the real commits.
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_GRAFT_FILE: '/dev/null',
    // Same as `git -c credential.helper=`: an empty value clears every helper set at any other level.
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    // Or git prints a hint about the empty grafts file above, into the output of every script and test a stage runs.
    GIT_CONFIG_KEY_1: 'advice.graftFileDeprecated',
    GIT_CONFIG_VALUE_1: 'false',
  };
}

/** Hosts a sandboxed command may never reach, whatever the config says. */
export const GITHUB_HOSTS = ['github.com', '*.github.com', 'api.github.com', 'githubusercontent.com', '*.githubusercontent.com'];
/**
 * Hosts a sandboxed command may reach: the npm registry. Everything else is refused. The model API is not on it (ADR 0017 point 6): no
 * command a stage runs needs it. Claude itself is not a sandboxed command and reaches the model only through its run's credential proxy,
 * and the run token is kept out of every command's environment, so the API would only be one more way out.
 */
export const BASE_ALLOWED_DOMAINS = ['registry.npmjs.org'];
/**
 * The hosts a stage may reach: the base list plus the config's extras, with every GitHub host, every IP address (in any spelling) and
 * every localhost name left out. A stage's allowed hosts are names. An address or a name for this machine would point a sandboxed
 * command at the run's credential proxy (and anything else listening here); on macOS the sandbox refused such a connection even with
 * `localhost` and `127.0.0.1` listed (24 Dec 2026, Claude Code 2.1.211), but that is the sandbox's choice, so the list never asks for
 * it. A DNS name that resolves to a loopback address passes: nothing is resolved here (ADR 0017 point 6).
 */
export const allowedDomains = (extraDomains: readonly string[] = []): string[] => [...new Set([...BASE_ALLOWED_DOMAINS, ...extraDomains.filter((d) => !isGithubHost(d) && !isAddressOrLocalhost(d))])];

const isGithubHost = (d: string) => /(^|\.)(github\.com|githubusercontent\.com)$/i.test(d.replace(/^\*\./, ''));

/** One part of an IPv4 address as resolvers read it: decimal, octal (a leading 0) or hex (0x). */
const IP_NUMBER = /^(0x[0-9a-f]*|\d+)$/;

/**
 * True for `localhost`, `*.localhost` and any IP address: dotted, a single number (decimal or hex), with octal or hex parts, short
 * (`127.1`), IPv6 bare or bracketed (mapped forms included), with or without a port, a `*.` prefix or a trailing dot.
 */
export const isAddressOrLocalhost = (d: string): boolean => {
  // NFKC and the ideographic full stop: the other ways a URL parser accepts digits and dots.
  let h = d.normalize('NFKC').replace(/\u3002/g, '.').trim().toLowerCase().replace(/^\*\./, '');
  h = /^\[(.*)\](:\d*)?$/.exec(h)?.[1] ?? h.replace(/^([^:]*):\d*$/, '$1');
  h = h.replace(/\.+$/, '');
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  // A colon left here is IPv6 (or no host name at all).
  return isIP(h) !== 0 || h.includes(':') || h.split('.').every((part) => IP_NUMBER.test(part));
};

/**
 * Layer 1: Claude Code's own OS sandbox (Seatbelt on macOS, bubblewrap on Linux) around every Bash command of
 * every stage, so `node`, `npm` and `pnpm` are fenced in too, not just the commands named in a deny list.
 * It is passed with --settings, so no project or user file can turn it off.
 *  - strictAllowlist: a host outside allowedDomains is refused, never prompted for.
 *  - allowUnsandboxedCommands false and no excludedCommands: nothing runs outside the sandbox.
 *  - failIfUnavailable: if the sandbox cannot start, Claude exits instead of running unfenced.
 *  - disableAllHooks: Claude Code hooks run outside the sandbox, so a hook in a repo's settings could reach GitHub.
 *  - autoAllowBashIfSandboxed false: being sandboxed does not approve a command by itself. In an edit stage the allowed-tools list decides
 *    which commands run; in a read-only stage Claude Code's own safety check approves others too (ADR 0017, "What a read-only stage may run").
 */
export function sandboxSettings(extraDomains: readonly string[] = []): Record<string, unknown> {
  const allowed = allowedDomains(extraDomains);
  return {
    // Hooks from user or project settings run outside the sandbox, so none may run in a stage.
    disableAllHooks: true,
    sandbox: {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: false,
      excludedCommands: [],
      network: { allowedDomains: allowed, deniedDomains: GITHUB_HOSTS, strictAllowlist: true },
      // No allowWrite here: `run` adds the run's own npm cache and tool config folder to it (withRunWritable, NPM_CACHE_PREFIX, XDG_CONFIG_PREFIX).
      filesystem: { denyRead: DENY_READ },
    },
  };
}

/**
 * NPM'S CACHE INSIDE CLAUDE'S SANDBOX (found on the server, job 9628d02c, 24 Oct 2026). On the server (Linux, bubblewrap) Claude Code's
 * Bash sandbox lets a command write only to the stage's folder and to Claude's own temp folder, so npm's default cache (~/.npm, under
 * the worker's HOME) is read-only there, and every stage that used npm wasted 4 to 6 commands: `npm install` with the default cache failed, `echo $TMPDIR` showed
 * nothing the agent could use, `mkdir -p /tmp/claude/npm-cache` failed, and only `--cache /tmp/claude-<uid>/npm-cache` (Claude's own
 * temp folder, whose name is Claude Code's business, not ours) worked.
 *
 * So each run gets a cache of its own: an empty folder made by `run` next to the gh one, named to the child as `npm_config_cache` and
 * added to the sandbox's allowWrite for that run only, then removed with the run. It is the only path added, it lives where the worker
 * already keeps its per-run folders (on the server, the unit's private /tmp; never HOME or a host path), and it is per run on purpose:
 * one cache shared by every job would let a prompt in one job plant a package that npm hands to the next. npm keeps its own temp files
 * and logs under the cache (`_cacache/tmp`, `_logs`), so this is enough for npm with no flags. TMPDIR is left alone: Claude Code sets
 * it for every sandboxed command itself, and on Linux it also uses TMPDIR as its own temp root, which this must not move.
 */
export const NPM_CACHE_PREFIX = 'bulig-npm-';

/**
 * CLAUDE CODE'S OWN FOLDER, PER RUN (#80). Claude Code keeps its state in one folder, `~/.claude` unless CLAUDE_CONFIG_DIR says
 * otherwise: every session's full transcript (`projects/`), the plan files plan mode writes (`plans/`), file history, shell snapshots.
 * A read-only stage's Read and Glob are not limited to the worktree (nor were an edit stage's then), so a later job, in any repository, could read an earlier job's plan and transcript,
 * code included, and a prompt-injected job could leave text there for the next one. Measured 17 Dec 2026 with the real CLI and these
 * very arguments: job A, a read-only stage, put a marker in its plan; job B, in another repository, found it in both A's plan file and
 * A's transcript. With CLAUDE_CONFIG_DIR set to a fresh folder per run (removed with the run) job B found nothing and HOME held none of it.
 * So each run that logs in from the environment (a token, which is how the server's worker logs in) gets its own empty folder here,
 * made and removed like the gh and npm ones. A host that logs Claude in through its own `~/.claude` (an interactive login) keeps it:
 * a fresh folder would have no login. There the plan files are still shared between runs; that host runs Claude as its owner's own
 * user anyway (ADR 0011). `--no-session-persistence` (buildArgs) stops the transcripts on every host: no run is ever resumed.
 */
export const CLAUDE_CONFIG_PREFIX = 'bulig-claude-';

/**
 * A CONFIG FOLDER FOR THE STAGE'S OWN TOOLS, PER RUN (19 Dec 2026). Tools a stage runs keep config where XDG_CONFIG_HOME says, else
 * `$HOME/.config`. Inside the sandbox the worker's HOME is read-only, so a tool that writes there dies. Seen in a Next.js repo: `npx
 * playwright test` starts `next build` as its webServer, Next's telemetry (the `conf` package) opens
 * `$HOME/.config/nextjs-nodejs/config.json.<n>`, gets EROFS, the build fails and no test runs. The stage cannot get round it: its
 * allowlist takes the bare command only, so `XDG_CONFIG_HOME=... npx ...`, `export` and a wrapper script all need approval.
 *
 * So each run gets an empty folder of its own, made like the npm one (same parent, real path, added to the sandbox's allowWrite for that
 * run only, removed with the run), named to the child as XDG_CONFIG_HOME. NEXT_TELEMETRY_DISABLED=1 goes in too, so Next does not try.
 * What does not move:
 *  - HOME, and XDG_CACHE_HOME is never set: Playwright finds the browser installed on the machine under HOME's `.cache/ms-playwright`,
 *    and it honours XDG_CACHE_HOME, so setting that would hide the browser.
 *  - Claude Code's own folder: Claude Code reads CLAUDE_CONFIG_DIR or `~/.claude`, never XDG_CONFIG_HOME (checked 19 Dec 2026 with the
 *    real CLI, 2.1.346: with XDG_CONFIG_HOME set to an empty folder it wrote to `~/.claude` with no CLAUDE_CONFIG_DIR and to
 *    CLAUDE_CONFIG_DIR with one, and left the XDG folder empty both times).
 *  - gh and git: GH_CONFIG_DIR and GIT_CONFIG_GLOBAL (hardenEnv) win over XDG_CONFIG_HOME for both.
 * An operator who names XDG_CONFIG_HOME in passEnv keeps that value and no folder is made: it is the only way the variable reaches the
 * child (it is not on the basic list), so it is a deliberate choice. That folder is then shared by every run, and the sandbox can write
 * it only if it already could.
 */
export const XDG_CONFIG_PREFIX = 'bulig-xdg-config-';

/** The child's environment with XDG_CONFIG_HOME set to `dir` (when there is one) and Next.js telemetry off. */
export function withStageConfig(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  return { ...env, ...(dir && { XDG_CONFIG_HOME: dir }), NEXT_TELEMETRY_DISABLED: '1' };
}

/** True when the child logs in from the environment (a token or key), so it needs nothing from a Claude folder of its own. */
export function logsInFromEnv(env: NodeJS.ProcessEnv): boolean {
  return [...CLAUDE_AUTH].some((n) => env[n]);
}

/** The child's environment with Claude Code's folder set to `dir`, whatever the host's CLAUDE_CONFIG_DIR was. */
export function withClaudeConfig(env: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  return { ...env, CLAUDE_CONFIG_DIR: dir };
}

/** The child's environment with npm's cache set to `cacheDir`. Any other spelling of the variable (npm reads it in any case) goes. */
export function withNpmCache(env: NodeJS.ProcessEnv, cacheDir: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (name.toLowerCase() !== 'npm_config_cache') out[name] = value;
  return { ...out, npm_config_cache: cacheDir };
}

/**
 * The argument list with `dir` added to the sandbox's allowWrite in the --settings that buildArgs put in (the first one). Nothing
 * else in the settings changes. A list with no --settings, or one whose value is not sandbox settings, is returned as it is.
 */
export function withRunWritable(args: readonly string[], dir: string): string[] {
  return withSandboxPaths(args, 'allowWrite', [dir]);
}

/** The argument list with `paths` added to one list of the sandbox's filesystem settings, as withRunWritable says. */
function withSandboxPaths(args: readonly string[], list: 'allowWrite' | 'denyRead', paths: readonly string[]): string[] {
  const at = args.indexOf('--settings');
  if (at === -1 || at + 1 >= args.length) return [...args];
  let settings: { sandbox?: { filesystem?: Record<string, unknown> } };
  try {
    settings = JSON.parse(args[at + 1]!) as typeof settings;
  } catch {
    return [...args];
  }
  const fs = settings?.sandbox?.filesystem;
  if (typeof fs !== 'object' || fs === null) return [...args];
  const before = Array.isArray(fs[list]) ? (fs[list] as unknown[]).filter((p): p is string => typeof p === 'string') : [];
  fs[list] = [...new Set([...before, ...paths])];
  const out = [...args];
  out[at + 1] = JSON.stringify(settings);
  return out;
}

/**
 * Where these paths really are, for each one that is a link or is reached through one. A path that is missing, or a link to nothing, is
 * left out: there is nothing to read. So is one that leads to anything but a file or a folder (a device, a pipe, a socket): `~/.gitconfig` linked to /dev/null is a common way to switch
 * it off, it holds nothing to hide, and git and most shell commands need /dev/null (hiding it did no harm on macOS; Linux was not tried).
 * `native` gives the name as the disk spells it.
 */
function realPaths(paths: readonly string[], folders = true): string[] {
  return paths.flatMap((path) => {
    try {
      const real = realpathSync.native(path);
      const kind = statSync(real);
      return real !== path && (kind.isFile() || (folders && kind.isDirectory())) ? [real] : [];
    } catch {
      return [];
    }
  });
}

/** The links directly in this folder: a key kept in a dotfiles folder and linked into `~/.ssh` can be read where it is kept. */
function linksIn(folder: string): string[] {
  try {
    return readdirSync(folder, { withFileTypes: true }).flatMap((e) => (e.isSymbolicLink() ? [join(folder, e.name)] : []));
  } catch {
    return []; // not a folder, or not there
  }
}

/**
 * The argument list with the read denials that depend on this host. A Read rule matches the path as it is written, and under a HOME that
 * is a link the sandbox of Claude Code 2.1.211 and 2.1.245 hid nothing (2.1.357 does), so a DENY_READ path that is a link, or is reached
 * through one, is denied where it leads as well, and so is a file that a link directly in one leads to (a linked folder there is not, since
 * it could be one the stage works in): in the --disallowedTools (the first one) and in the sandbox's denyRead, from one list, for every stage. A
 * read-only stage (plan mode) is also kept out of Claude's own files under HOME and the host's CLAUDE_CONFIG_DIR by their real paths, and
 * out of the login and state files in `claudeDir`, the folder made for this run ('' when there is none). Those are Read rules only.
 * `env` is the child's, before `claudeDir` goes into it.
 */
export function withReadsDenied(args: readonly string[], env: NodeJS.ProcessEnv, claudeDir: string): string[] {
  const at = args.indexOf('--disallowedTools');
  if (at === -1 || at + 1 >= args.length) return [...args];
  const readonly = args[args.indexOf('--permission-mode') + 1] === 'plan';
  const underHome = (paths: readonly string[]) => paths.map((p) => p.replace(/^~/, () => env.HOME || homedir()));
  const named = underHome(DENY_READ);
  const hidden = [...realPaths(named), ...realPaths(named.flatMap(linksIn), false)];
  const shared = env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : [];
  const claude = readonly ? [...shared, ...realPaths([...underHome(CLAUDE_HOME_FILES), ...shared]), ...(claudeDir ? RUN_CLAUDE_FILES.map((f) => join(claudeDir, f)) : [])] : [];
  const out = withSandboxPaths(args, 'denyRead', hidden);
  // Read compares the composed form of a name (one character for an accented letter), Grep and Glob the name as it is on disk.
  out[at + 1] = [...new Set([out[at + 1]!, ...[...hidden, ...claude].flatMap((p) => [p, p.normalize('NFC')]).map(readDenial)])].join(',');
  return out;
}

/**
 * The argument list for one run. Every run is a fresh session: there is no resume or continue flag,
 * so a reviewer never sees the build session's context. And nothing is ever resumed, so no session is saved to disk either
 * (`--no-session-persistence`): a saved transcript is something a later job could read (#80). Every `@` in the prompt is made full-width
 * (`noFileMentions`), so Claude Code attaches no file an `@path` names, whichever kernel built the prompt (docs/spikes/0017-at-mentions.md).
 *
 * And the repository's own Claude Code files are never loaded (ADR 0017 step 9): `--setting-sources` is empty (or the operator's
 * `user`, see splitSettingSources) and `--strict-mcp-config` leaves out every MCP server not named by --mcp-config.
 */
export function buildArgs(req: StageRequest, extra: string[] = [], allowDomains: readonly string[] = []): string[] {
  const args = ['-p', noFileMentions(req.prompt), '--output-format', 'stream-json', '--verbose', '--model', req.model, '--settings', JSON.stringify(sandboxSettings(allowDomains)), '--no-session-persistence', '--tools', OFFERED_TOOLS[req.mode === 'edit' ? 'edit' : 'readonly'].join(',')];
  if (req.mode === 'edit') {
    args.push('--permission-mode', 'acceptEdits', '--allowedTools', EDIT_TOOLS.join(','), '--disallowedTools', EDIT_DENIED_TOOLS.join(','));
  } else {
    args.push('--permission-mode', 'plan', '--allowedTools', READONLY_TOOLS.join(','), '--disallowedTools', READONLY_DENIED_TOOLS.join(','));
  }
  const { rest, sources } = splitSettingSources(extra);
  return [...args, '--setting-sources', sources, '--strict-mcp-config', ...rest];
}

/**
 * One thing Claude did in a run, taken from the tool-use records in its stream, never from its text.
 * `ok` is false when the tool reported an error or never reported back.
 */
export interface EvidenceRecord {
  tool: string;
  kind: 'read' | 'search' | 'edit' | 'run' | 'other';
  /** The file path, search pattern or shell command, flattened and cut at 300 characters. A line break in a command is kept as ` ; `. A command that went to the background gets ` &` after the cut. */
  target: string;
  ok: boolean;
  /** For a successful Bash call: the files named by `diff --git a/<path> b/<path>` headers in its output, so a `git diff` counts as reading them. */
  diffPaths?: string[];
  /**
   * For a failed Bash call: what it printed, flattened, start and end kept, at most 300 characters, anything token-shaped and every secret the run was handed blanked.
   * Kept only so a person can see why a command failed (19 Dec 2026: every plain `npx playwright test` failed inside the sandbox and
   * the record said only "failed"). The gate never counts it as evidence of anything.
   */
  out?: string;
}

const MAX_RECORDS = 300;
/** How many of a timed-out run's slowest calls, of its last ones and of those that never ended go to the worker's log. */
const TIMELINE_SLOWEST = 8;
const TIMELINE_LAST = 5;
/** Most calls without a result that are followed at once, so the log's memory stays bounded. */
const TIMELINE_OPEN = 200;
const MAX_TARGET = 300;
const MAX_DIFF_PATHS = 200;
/** Most diff paths kept from a whole run, so the records stay small however many diffs Claude prints. */
const MAX_DIFF_PATHS_RUN = 1000;
const KINDS: Record<string, EvidenceRecord['kind']> = {
  Read: 'read',
  Glob: 'search',
  Grep: 'search',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Bash: 'run',
};

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]+/g;

const flat = (v: unknown): string =>
  clipText(
    (typeof v === 'string' ? v : '')
    .replace(CONTROL, ' ')
    .replace(/\s+/g, ' ')
    .trim(),
    MAX_TARGET,
  );

/**
 * A shell command, flattened. A line break in it stays a split (` ; `), so the gate reads `git diff x` newline `cat f` as two
 * commands and not as one `git diff` with two paths. A break at the very start or end is only trimmed.
 */
const flatCommand = (v: unknown): string =>
  flat(
    (typeof v === 'string' ? v : '')
      .trim()
      .replace(/[\r\n\u2028\u2029\u0085]+/g, ' ; '),
  );

/** Marks a command whose end nobody saw, the way a shell writes it. The evidence gate counts no run on a line with a lone `&` in it. */
const inBackground = (target: string): string => (target.endsWith(' &') ? target : `${target} &`);

/**
 * What Claude Code answers when a command goes to the background, asked for or moved there (wordings of 2.1.346 to 2.1.357). It
 * is not an error, so without this a test run that never ended would be recorded as one that passed.
 */
const BACKGROUND_REPLY =
  /^[ \t]*(?:Command (?:running in background with ID\b|did not complete within its\b.{0,60}\bmoved to the background\b|was moved to the background\b|was manually backgrounded\b)|Not started: this same command\b)/m;
/**
 * What the command had printed by then comes before the notice. The structured result says it all the same, but the messages of a
 * sub-agent have none, so there the notice counts on any line. A run that printed such a line itself is then marked too: a warning
 * too many, never a pass.
 */
const wentToBackground = (msg: object, text: string): boolean => {
  const { tool_use_result: r } = msg as { tool_use_result?: unknown };
  const at = text.search(BACKGROUND_REPLY);
  if (typeof r !== 'object' || r === null) return at >= 0;
  return typeof (r as { backgroundTaskId?: unknown }).backgroundTaskId === 'string' || at === 0;
};

function recordOf(tool: string, input: unknown): EvidenceRecord {
  const i = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
  const kind = Object.hasOwn(KINDS, tool) ? KINDS[tool]! : 'other';
  const target =
    kind === 'run' ? flatCommand(i.command) : kind === 'search' ? flat(i.pattern) : kind === 'other' ? '' : flat(i.file_path) || flat(i.notebook_path);
  return { tool: clipText(flat(tool), 60), kind, target: kind === 'run' && i.run_in_background === true ? inBackground(target) : target, ok: false };
}

/** The text of a tool_result: a string, or a list of blocks of which only the text ones are read. */
const resultText = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content.map((b) => (typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'text' && typeof (b as { text?: unknown }).text === 'string' ? (b as { text: string }).text : '')).join('\n')
      : '';

const OUT_HEAD = 80;
const flatOut = (s: string): string => s.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();
/** `text` on one line with credentials blanked: `secrets` by their exact text, before and after flattening, and anything shaped like a token. */
const blankFlat = (text: string, secrets: readonly string[]): string =>
  blankTokens(blankSecrets(flatOut(blankSecrets(text, secrets)), secrets.map(flatOut)));

/**
 * The values in a Claude child's environment that are secrets it was handed: the Claude login variables and everything `passEnv`
 * let through. Not the basics (PATH, HOME, LANG, ...) and not Claude's own non-secret settings, which are shown as they are.
 */
export function secretValuesOf(env: NodeJS.ProcessEnv): string[] {
  const out = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || ENV_ALLOW.has(name) || ENV_ALLOW_PREFIXES.some((p) => name.startsWith(p))) continue;
    if (CLAUDE_PREFIXES.some((p) => name.startsWith(p)) && !SECRET_LOOKING.test(name)) continue;
    if (value.length >= MIN_SECRET_CHARS) out.add(value);
  }
  return [...out];
}

/**
 * The output of a failed command, as kept in its record: start and end, at most MAX_TARGET characters, credentials blanked. `secrets`
 * are blanked by their exact text (see MIN_SECRET_CHARS), before and after flattening, so one with a line break in it goes too. The cut
 * never splits a character: the start goes through clipText, and the end starts after half a surrogate pair, not on it.
 */
export function failureOut(output: string, secrets: readonly string[] = []): string {
  const t = blankFlat(output, secrets);
  if (t.length <= MAX_TARGET) return t;
  const head = clipText(t, OUT_HEAD);
  let from = t.length - (MAX_TARGET - head.length - 3);
  const c = t.charCodeAt(from);
  if (c >= 0xdc00 && c <= 0xdfff) from++;
  return `${head} … ${t.slice(from)}`;
}

/** One tool call of a run, for the log of a run that timed out. `label` is ready to print. */
interface TimedCall {
  n: number;
  label: string;
  from: number;
  to?: number;
  ok?: boolean;
}

/**
 * When each tool call of a run started and ended, for a person to read after a timeout. Kept apart from the evidence records: those stop
 * at MAX_RECORDS and are cut before anything is blanked, and a stuck call is often the last of many. Holds a bounded number of calls.
 */
class CallTimes {
  count = 0;
  private readonly open = new Map<string, TimedCall>();
  private last: TimedCall[] = [];
  private slowest: TimedCall[] = [];

  constructor(private readonly secrets: readonly string[]) {}

  start(id: string, tool: string, input: unknown): void {
    const i = (typeof input === 'object' && input !== null ? input : {}) as Record<string, unknown>;
    const raw = [i.command, i.pattern, i.file_path, i.notebook_path].find((v) => typeof v === 'string') as string | undefined;
    // Blanked whole and cut after, or half a secret could be left at the cut.
    const target = clipText(blankFlat(raw ?? '', this.secrets), MAX_TARGET);
    const call: TimedCall = { n: ++this.count, label: `${clipText(flatOut(tool), 60)} ${target}`.trimEnd(), from: performance.now() };
    if (this.open.size < TIMELINE_OPEN) this.open.set(id, call);
    this.last = [...this.last, call].slice(-TIMELINE_LAST);
  }

  /** `background`: the call was answered because its command went to the background, so the command may still be running. */
  end(id: string, ok: boolean, background = false): void {
    const call = this.open.get(id);
    if (!call) return;
    this.open.delete(id);
    call.to = performance.now();
    call.ok = ok;
    if (background) call.label = inBackground(call.label);
    this.slowest = [...this.slowest, call].sort((a, b) => took(b) - took(a)).slice(0, TIMELINE_SLOWEST);
  }

  /** One line per call: the slowest ones, the last ones and the first and last few that never ended, oldest first, with start and length. */
  lines(from: number, now: number): string[] {
    const open = [...this.open.values()];
    const shown = new Set([...this.slowest, ...this.last, ...open.slice(0, TIMELINE_LAST), ...open.slice(-TIMELINE_LAST)]);
    const sec = (ms: number) => Math.max(0, Math.round(ms / 1000));
    return [...shown]
      .sort((a, b) => a.n - b.n)
      .map((c) => `at ${sec(c.from - from)}s, ${sec((c.to ?? now) - c.from)}s, ${c.to === undefined ? 'NOT ENDED' : c.ok ? 'ok' : 'failed'}: ${c.label}`);
  }
}
const took = (c: TimedCall): number => (c.to ?? c.from) - c.from;

const DIFF_HEADER = /^diff --git (a\/.+ b\/.+)$/gm;

/**
 * The files a diff showed, from its `diff --git a/<path> b/<path>` header lines. A quoted header (a path with odd
 * characters) or one without the a/ and b/ prefixes is left out: a missed file only costs a warning. A rename names both.
 * `git diff --stat` and `--name-only` print no headers, so they give nothing.
 */
export function diffPathsOf(output: string): string[] {
  const out = new Set<string>();
  for (const m of output.matchAll(DIFF_HEADER)) {
    if (out.size >= MAX_DIFF_PATHS) break;
    const rest = m[1]!;
    const n = (rest.length - 5) / 2;
    const same = rest.slice(2, 2 + n);
    if (Number.isInteger(n) && rest === `a/${same} b/${same}`) out.add(same);
    else if (rest.split(' b/').length === 2) for (const p of [rest.slice(2, rest.indexOf(' b/')), rest.slice(rest.indexOf(' b/') + 3)]) out.add(p);
  }
  return [...out].map(flat).filter(Boolean);
}

/**
 * Every tool call in a stream-json run, paired with its result. Only `assistant` messages can start a record
 * (a tool_use block) and only `user` messages can settle one (a tool_result block with the same id). The text
 * the model wrote is never read, so nothing the model says can add a record. Of a tool result only two things are
 * read: whether it is an error, for a successful Bash call the `diff --git` header lines (see diffPathsOf), which the
 * gate counts only when the command was a git diff or show, and for a failed Bash call a short copy of what it printed (see
 * failureOut), which the gate only stores for a person to read.
 */
export function evidenceFrom(lines: readonly unknown[], secrets: readonly string[] = []): EvidenceRecord[] {
  const c = new EvidenceCollector(secrets);
  for (const line of lines) c.add(line);
  return c.records;
}

/** The same pairing, one message at a time, so a stream can be read as it arrives. Holds at most MAX_RECORDS records. */
class EvidenceCollector {
  readonly records: EvidenceRecord[] = [];
  readonly calls: CallTimes;
  private readonly open = new Map<string, EvidenceRecord>();
  private diffBudget = MAX_DIFF_PATHS_RUN;

  /** `secrets`: the values blanked from a failed command's output wherever they show (see failureOut). */
  constructor(private readonly secrets: readonly string[] = []) {
    this.calls = new CallTimes(secrets);
  }

  /** Settle calls from a line that was too long to parse: `failed` is true if the line said any of its results was an error. */
  settleSkipped(ids: Iterable<string>, failed: boolean): void {
    for (const id of ids) {
      this.calls.end(id, !failed);
      const rec = this.open.get(id);
      if (rec) {
        rec.ok = !failed;
        this.open.delete(id);
      }
    }
  }

  add(line: unknown): void {
    const msg = (line as { type?: unknown; message?: { content?: unknown } } | null) ?? {};
    const content = msg.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content as Record<string, unknown>[]) {
      if (typeof block !== 'object' || block === null) continue;
      if (msg.type === 'assistant' && block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        this.calls.start(block.id, block.name, block.input);
        if (this.records.length >= MAX_RECORDS) continue;
        const rec = recordOf(block.name, block.input);
        this.open.set(block.id, rec);
        this.records.push(rec);
      } else if (msg.type === 'user' && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
        this.calls.end(block.tool_use_id, block.is_error !== true, block.is_error !== true && wentToBackground(msg, resultText(block.content)));
        const rec = this.open.get(block.tool_use_id);
        if (rec) {
          rec.ok = block.is_error !== true;
          if (rec.ok && rec.kind === 'run') {
            if (wentToBackground(msg, resultText(block.content))) rec.target = inBackground(rec.target);
            const shown = this.diffBudget > 0 ? diffPathsOf(resultText(block.content)).slice(0, this.diffBudget) : [];
            this.diffBudget -= shown.length;
            if (shown.length) rec.diffPaths = shown;
          }
          if (!rec.ok && rec.kind === 'run') {
            const out = failureOut(resultText(block.content), this.secrets);
            if (out) rec.out = out;
          }
          this.open.delete(block.tool_use_id);
        }
      }
    }
  }
}

/**
 * What the worktree looked like when the run ended, read from disk by the worker, never from the model's text. The evidence
 * gate uses it to tell a package import specifier (`lodash/chunk.js`) from a file in the repo.
 */
export interface RepoFacts {
  /**
   * The name, lowercased, of every folder and symlink in the worktree outside `node_modules` and `.git`, at any depth. Only
   * names an npm package or scope could have are kept, since the gate asks about no others. A path whose first folder is not
   * in this list does not exist anywhere in the worktree.
   */
  dirs: string[];
  /** The names in `dependencies` and `devDependencies` of the worktree's own package.json. [] when there is no package.json; left out when it cannot be read. */
  deps?: string[];
}

/**
 * The caps on worktree facts, shared with worker-gateway's wire schema so a remote worker's facts pass exactly when the in-process
 * worker's would. `entries`: most folder entries walked (a bigger worktree gets no facts, and the gate behaves as it did before it had
 * any). `names`: most names in each list. `nameLength`: longest name, npm's own limit.
 */
export const REPO_FACT_LIMITS = { entries: 50_000, names: 2000, nameLength: 214 } as const;
/** A name an npm package or an npm scope can have: lowercase, not starting with `.` or `_`. */
const NPM_NAME = /^@?[a-z0-9~-][a-z0-9._~-]*$/;
const factName = (name: string) => name.length <= REPO_FACT_LIMITS.nameLength && NPM_NAME.test(name);

type ChangedLog = { note(reason: string): void; warn(reason: string): void };

/** Where a reason why the list cannot be made goes: a repository with no origin is ordinary (`note`), anything else is a `warn`. */
const tell = (log: ChangedLog, err: unknown) => (err instanceof NoOriginError ? log.note : log.warn)(err instanceof Error ? err.message : String(err));

/**
 * The commit the job folder's branch grew from, read BEFORE the stage runs (#99). A stage that can run commands in the folder could move
 * `origin/<base>` and so change what counts as "changed"; reading it first, as the gateway does at claim time, keeps the stage out of it.
 * An error is kept, not thrown: the stage runs either way, and the list is simply left out.
 */
async function baseBeforeRun(pin: GitPin | undefined, baseBranch: string | undefined): Promise<{ base: string } | { error: unknown }> {
  if (!pin) return { error: new Error('the folder is not a git work folder') };
  try {
    return { base: await resolveBaseCommit(pin, baseBranch) };
  } catch (error) {
    return { error };
  }
}

/**
 * The paths the job folder has changed since `base` (read before the run), listed by the kernel's own git (ADR 0012). Undefined when
 * the list cannot be made, and the stage is not affected.
 */
async function changedPathsOf(pin: GitPin, base: { base: string } | { error: unknown }, log: ChangedLog): Promise<{ paths: string[]; cut: boolean } | undefined> {
  if ('error' in base) {
    tell(log, base.error);
    return undefined;
  }
  try {
    return await changedPathsSince(pin, base.base);
  } catch (err) {
    tell(log, err);
    return undefined;
  }
}

/** The facts for one worktree. Never throws: anything that goes wrong (a folder it cannot read, too many entries) gives undefined. */
export async function repoFactsOf(cwd: string): Promise<RepoFacts | undefined> {
  try {
    const dirs = new Set<string>();
    const todo = [cwd];
    let seen = 0;
    while (todo.length) {
      const dir = todo.pop()!;
      // One entry at a time, so the entry cap holds inside a single huge folder too. Leaving the loop early closes the folder.
      for await (const ent of await opendir(dir)) {
        if (++seen > REPO_FACT_LIMITS.entries) return undefined;
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        // A symlink is never followed, but its name counts: `lodash -> ../x` makes `lodash/chunk.js` a real path.
        if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
        // Lowercased, so a `Lodash` folder on a case-insensitive disk still counts as `lodash`.
        const name = ent.name.toLowerCase();
        if (factName(name)) dirs.add(name);
        if (dirs.size > REPO_FACT_LIMITS.names) return undefined;
        if (ent.isDirectory()) todo.push(join(dir, ent.name));
      }
    }
    const facts: RepoFacts = { dirs: [...dirs].sort() };
    const deps = await depsOf(join(cwd, 'package.json'));
    if (deps) facts.deps = deps;
    return facts;
  } catch {
    return undefined;
  }
}

/** The largest package.json read. A bigger one gives no dependencies. */
export const MAX_PACKAGE_JSON_BYTES = 1024 * 1024;

export type WorktreeFile = { ok: true; text: string } | { ok: false; why: 'missing' | 'symlink' | 'not-a-file' | 'too-large' | 'unreadable' };

/**
 * Read one file from a worktree, which the stage could have made into anything: a FIFO (open would block a libuv thread for good),
 * a symlink to /dev/zero or to a huge file, a folder. Only a regular file, never through a symlink, at most `max` bytes:
 * open with O_NOFOLLOW and O_NONBLOCK, fstat the open descriptor (so what is checked is what is read), and read at most max + 1
 * bytes from it. Never throws. Any new code that reads a worktree file must go through this.
 */
export async function readWorktreeFile(file: string, max: number): Promise<WorktreeFile> {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fsConstants;
  // Without both flags (Windows) the guards cannot hold, so nothing is read.
  if (typeof O_NOFOLLOW !== 'number' || typeof O_NONBLOCK !== 'number') return { ok: false, why: 'unreadable' };
  let fh: FileHandle | undefined;
  try {
    try {
      fh = await open(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      // O_NOFOLLOW on a symlink: ELOOP on Linux and macOS, EMLINK on FreeBSD.
      return { ok: false, why: code === 'ENOENT' ? 'missing' : code === 'ELOOP' || code === 'EMLINK' ? 'symlink' : 'unreadable' };
    }
    const st = await fh.stat();
    if (!st.isFile()) return { ok: false, why: 'not-a-file' };
    if (st.size > max) return { ok: false, why: 'too-large' };
    // The file can grow after the fstat, so the read itself is capped too: one byte past the cap means too large.
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    while (n < buf.length) {
      const { bytesRead } = await fh.read(buf, n, buf.length - n, n);
      if (bytesRead === 0) break;
      n += bytesRead;
    }
    if (n > max) return { ok: false, why: 'too-large' };
    return { ok: true, text: buf.subarray(0, n).toString('utf8') };
  } catch {
    return { ok: false, why: 'unreadable' };
  } finally {
    await fh?.close().catch(() => {});
  }
}

/**
 * The dependency and devDependency names of one package.json: [] when the file is not there, undefined when it is anything but a
 * small regular file holding an object. Undefined leaves `deps` out of the facts and keeps `dirs`: that only turns the dependency
 * signal off, so the gate asks for more records, never fewer (the folder list, which keeps repo files in, does not depend on it).
 */
async function depsOf(file: string): Promise<string[] | undefined> {
  const read = await readWorktreeFile(file, MAX_PACKAGE_JSON_BYTES);
  if (!read.ok) return read.why === 'missing' ? [] : undefined;
  try {
    const pkg = JSON.parse(read.text) as unknown;
    if (typeof pkg !== 'object' || pkg === null || Array.isArray(pkg)) return undefined;
    const names = new Set<string>();
    for (const field of ['dependencies', 'devDependencies'] as const) {
      const list = (pkg as Record<string, unknown>)[field];
      if (list === undefined) continue;
      if (typeof list !== 'object' || list === null || Array.isArray(list)) return undefined;
      for (const name of Object.keys(list)) if (isPackageName(name)) names.add(name);
    }
    return names.size > REPO_FACT_LIMITS.names ? undefined : [...names].sort();
  } catch {
    return undefined;
  }
}

/** `lodash` or `@scope/name`, by npm's rules for new packages. */
const isPackageName = (name: string) => name.length <= REPO_FACT_LIMITS.nameLength && /^(?:@[a-z0-9~-][a-z0-9._~-]*\/)?[a-z0-9~-][a-z0-9._~-]*$/.test(name);

export interface RunResult {
  ok: boolean;
  result: string;
  costUsd?: number;
  sessionId?: string;
  error?: string;
  /** What Claude did in this run. Set only when the output was a stream. */
  evidence?: EvidenceRecord[];
}

/** The longest stream line that is parsed. A longer one (a huge tool result) is skipped, never held whole; a skipped tool result still settles its call (see LineSkim). */
export const MAX_LINE_BYTES = 1024 * 1024;
/** The old single-object output is one line, so the first line of the output may be this long. */
export const MAX_SINGLE_OBJECT_BYTES = 8 * 1024 * 1024;
const HEAD_CHARS = 300;
const STDERR_KEEP = 4096;

/** Characters kept from the end of one piece to the start of the next, so a key split across two pipe reads is still found. */
const SKIM_CARRY = 320;
const SKIM_MAX_IDS = 64;
const SKIM_ID = /"tool_use_id"\s*:\s*"([^"\\]{1,200})"/g;
const SKIM_ERROR = /"is_error"\s*:\s*true\b/;
const SKIM_USER = /^\s*\{\s*"type"\s*:\s*"user"/;

/**
 * Reads the outline of a line that is too long to parse, without keeping it. Only the unescaped keys `tool_use_id`
 * and `is_error` are looked for: text inside a tool's output has its quotes escaped, so it cannot spell either key.
 * It tells whether the line is a user message, which ids it names, and whether any result on it was an error.
 */
class LineSkim {
  private carry = '';
  private head = '';
  private ids = new Set<string>();
  private failed = false;

  feed(piece: Buffer): void {
    if (piece.length === 0) return;
    const text = this.carry + piece.toString('latin1');
    if (this.head.length < 64) this.head += text.slice(this.carry.length, this.carry.length + 64 - this.head.length);
    if (!this.failed && SKIM_ERROR.test(text)) this.failed = true;
    for (const m of text.matchAll(SKIM_ID)) if (this.ids.size < SKIM_MAX_IDS) this.ids.add(m[1]!);
    this.carry = text.slice(-SKIM_CARRY);
  }

  /** Settle what the line named, then forget it. Only a line that starts as a user message can settle a call. */
  settle(into: EvidenceCollector): void {
    if (SKIM_USER.test(this.head)) into.settleSkipped(this.ids, this.failed);
    this.carry = '';
    this.head = '';
    this.ids = new Set();
    this.failed = false;
  }
}

/**
 * Reads what `claude -p --output-format stream-json --verbose` prints, as it arrives: one JSON object per line, the
 * last one of type "result". Only the evidence records, the result line and a short head of the output are kept,
 * so memory does not grow with what the tools printed. The older single-object output (one line, no records) is
 * still understood, up to MAX_SINGLE_OBJECT_BYTES.
 */
export class OutputParser {
  /** The most bytes held at any moment (the unfinished line, the result, the head). For tests and diagnostics. */
  peakRetained = 0;
  private pending: Buffer[] = [];
  private pendingLen = 0;
  private skipping = false;
  private lines = 0;
  private objects = 0;
  private skipped = 0;
  private oversizeFirst = false;
  private resultLen = 0;
  private result: Record<string, unknown> | undefined;
  private single: Record<string, unknown> | undefined;
  private head = '';
  private readonly evidence: EvidenceCollector;
  private readonly startedAt = performance.now();
  private lastAt = this.startedAt;
  private readonly skim = new LineSkim();

  /** `secrets`: values to blank from a failed command's output, for a run the values of secretValuesOf(its env). */
  constructor(secrets: readonly string[] = []) {
    this.evidence = new EvidenceCollector(secrets);
  }

  write(chunk: Buffer): void {
    this.lastAt = performance.now();
    if (this.head.length < HEAD_CHARS) this.head += clipText(chunk.toString('utf8', 0, HEAD_CHARS * 4), HEAD_CHARS - this.head.length);
    let pos = 0;
    while (pos < chunk.length) {
      const nl = chunk.indexOf(10, pos);
      const end = nl === -1 ? chunk.length : nl;
      if (!this.skipping) {
        this.pending.push(chunk.subarray(pos, end));
        this.pendingLen += end - pos;
        this.track();
        if (this.pendingLen > (this.lines === 0 ? MAX_SINGLE_OBJECT_BYTES : MAX_LINE_BYTES)) {
          if (this.lines === 0) this.oversizeFirst = true;
          // The content is dropped, but its outline is kept: a long tool result still says which call it answers and whether it failed.
          for (const piece of this.pending) this.skim.feed(piece);
          this.pending = [];
          this.pendingLen = 0;
          this.skipping = true;
          this.skipped++;
        }
      } else {
        this.skim.feed(chunk.subarray(pos, end));
      }
      if (nl === -1) break;
      if (this.skipping) this.skim.settle(this.evidence);
      else this.line();
      this.skipping = false;
      this.lines++;
      pos = nl + 1;
    }
  }

  private track(): void {
    this.peakRetained = Math.max(this.peakRetained, this.pendingLen + this.resultLen + this.head.length);
  }

  private line(): void {
    const text = Buffer.concat(this.pending, this.pendingLen).toString('utf8').trim();
    this.pending = [];
    this.pendingLen = 0;
    if (!text) return;
    let o: unknown;
    try {
      o = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof o !== 'object' || o === null || Array.isArray(o)) return;
    const obj = o as Record<string, unknown>;
    if (this.objects++ === 0 && typeof obj.type !== 'string') this.single = obj;
    this.evidence.add(obj);
    if (obj.type === 'result') {
      this.result = obj;
      this.resultLen = text.length;
      this.track();
    }
  }

  /** What a run that was stopped had been doing, for the worker's log: a summary line, then the calls (see CallTimes). */
  timeline(): string[] {
    const now = performance.now();
    const n = this.evidence.calls.count;
    const sec = (ms: number) => Math.round(ms / 1000);
    return [`${n} tool call${n === 1 ? '' : 's'}, last output ${sec(now - this.lastAt)}s before the end`, ...this.evidence.calls.lines(this.startedAt, now)];
  }

  finish(): RunResult {
    if (this.skipping) this.skim.settle(this.evidence);
    else if (this.pendingLen > 0) this.line(); // the last line may have no newline
    const data = this.result ?? this.single;
    if (!data) {
      if (this.oversizeFirst) {
        return { ok: false, result: '', error: `claude printed a single JSON object over ${MAX_SINGLE_OBJECT_BYTES / 1024 / 1024} MiB, which is too large to read` };
      }
      if (this.objects > 0 || this.skipped > 0) {
        const skipped = this.skipped > 0 ? ` (${this.skipped} line${this.skipped === 1 ? '' : 's'} over ${MAX_LINE_BYTES / 1024 / 1024} MiB skipped)` : '';
        return { ok: false, result: '', error: `claude printed no result line${skipped}: ${this.head}` };
      }
      return { ok: false, result: '', error: `claude printed output that is not JSON: ${this.head.trim()}` };
    }
    // A single object that is not a result (a stream that stopped early) is not an answer.
    if (typeof data.type === 'string' && data.type !== 'result') {
      return { ok: false, result: '', error: `claude printed no result: ${this.head}` };
    }
    const result = typeof data.result === 'string' ? data.result : '';
    const sessionId = typeof data.session_id === 'string' ? data.session_id : undefined;
    const costUsd = typeof data.total_cost_usd === 'number' ? data.total_cost_usd : undefined;
    if (data.is_error === true) {
      return { ok: false, result, error: result || 'claude reported an error', ...(sessionId && { sessionId }) };
    }
    const evidence = this.objects > 1 ? this.evidence.records : undefined;
    return { ok: true, result, ...(sessionId && { sessionId }), ...(costUsd !== undefined && { costUsd }), ...(evidence && { evidence }) };
  }
}

/** Parse the whole output of a run held in memory. The plugin itself uses OutputParser on the live pipe. */
export function parseClaudeOutput(stdout: string): RunResult {
  const p = new OutputParser();
  p.write(Buffer.from(stdout, 'utf8'));
  return p.finish();
}

/** Where `run` says what it could not clean up, when the caller gives no logger. */
const stderrWarn = (line: string) => void process.stderr.write(`${line}\n`);

/**
 * Give the owner back read, write and search on every folder under `root`, and read and write on every file, so the tree can be
 * removed. A sandboxed command can write in the run's npm cache, so it can leave a folder there that the worker cannot empty
 * (`chmod 500` on a folder with a file in it makes rmSync throw EACCES). Symlinks are never followed (lstat, and a link is skipped):
 * chmod would change the target, which can be anywhere. Only owner bits are ever added, and only on what this user owns, so a
 * link swapped in between the lstat and the chmod gains nothing this user could not already do, and by the time this runs the run's
 * whole process group has been killed (run's sweep), so nothing of the run is left to swap one in (#75). Errors are ignored: the
 * retried rm says what is left. Async, like the rm: a big locked tree must not hold up the event loop (#75).
 */
export async function unlockTree(root: string): Promise<void> {
  const stack = [root];
  while (stack.length > 0) {
    const path = stack.pop()!;
    let st;
    try {
      st = await lstat(path);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    try {
      await chmod(path, (st.mode & 0o7777) | (st.isDirectory() ? 0o700 : 0o600));
    } catch {
      // fall through: the retry reports what could not go
    }
    if (!st.isDirectory()) continue;
    let names: string[] = [];
    try {
      names = await readdir(path);
    } catch {
      continue;
    }
    for (const name of names) stack.push(join(path, name));
  }
}

/**
 * Remove a per-run folder and never throw. If the first try fails (a sandboxed command locked part of it), unlock the tree and try
 * once more; if that fails too, say so in one line (the path and the error code) and move on. A cleanup that threw would escape the
 * child's 'close' listener and end the whole worker process, taking every other slot's run with it (review of #71, 24 Oct 2026).
 * Async and never rejects: removing a 20k-entry tree with rmSync held the event loop for 3 to 5 s, and 101k entries for 25 s, close to
 * the 30 s after which the kernel takes a remote worker for lost (#75).
 */
export async function removeRunDir(dir: string, warn: (line: string) => void = stderrWarn): Promise<void> {
  try {
    await rm(dir, { recursive: true, force: true });
    return;
  } catch {
    // locked by the run: unlock and try once more
  }
  try {
    await unlockTree(dir);
    await rm(dir, { recursive: true, force: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code ?? (err instanceof Error ? err.message : String(err));
    try {
      warn(`worker-claude-code: could not remove ${dir}: ${code}`);
    } catch {
      // a logger that throws must not undo the point of this function
    }
  }
}

export interface RunOptions {
  /**
   * The run token the child gets in place of the real login (ADR 0017 point 6). The caller makes it with newRunToken() so its screen can
   * hold it too; made here when not given.
   */
  runToken?: string;
}

/** How long after its run's timeout a run token still lives if nothing revokes it: the kill grace, the sweep and a margin. */
export const RUN_TOKEN_MARGIN_MS = 2 * 60 * 1000;

/**
 * Start one Claude run and wait for it. Exported so `bulig worker` runs exactly the same process, in the same sandbox, as the in-process
 * worker, and so each host runs its own credential proxy.
 *
 * `env` is the environment built for Claude (buildClaudeEnv), login included. When it holds a login (loginOf: a token or key), the login
 * never reaches the child: a per-run credential proxy (proxy.ts) holds it, on this host's 127.0.0.1, and the child gets the proxy's
 * address and a run token instead (proxiedEnv). The token is revoked and the proxy closed in the same cleanup that removes the run's
 * folders, whatever way the run ends, and it expires on its own RUN_TOKEN_MARGIN_MS after the run's timeout. A host whose Claude logs in
 * through its own `~/.claude` (no login in the environment) runs as before: there is no login here to keep away.
 */
export async function run(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  env: NodeJS.ProcessEnv,
  children: Set<ChildProcess>,
  onSpawn: (child: ChildProcess) => () => void,
  /** Where a folder that could not be removed is reported, one line each. Defaults to stderr. */
  warn: (line: string) => void = stderrWarn,
  opts: RunOptions = {},
): Promise<RunResult> {
  // Here, so the in-process worker and the remote one check the same way (ADR 0017 step 9), and before the proxy takes the login.
  const refused = repoSettingsRefusal(cwd);
  if (refused) return { ok: false, result: '', error: refused };
  const login = loginOf(env);
  if (!login) return runChild(bin, args, cwd, timeoutMs, env, env, children, onSpawn, warn, undefined);
  const token = opts.runToken ?? newRunToken();
  let proxy: CredentialProxy;
  try {
    proxy = await startCredentialProxy({ login, token, upstream: env.ANTHROPIC_BASE_URL || DEFAULT_UPSTREAM, ttlMs: timeoutMs + RUN_TOKEN_MARGIN_MS });
  } catch (err) {
    return { ok: false, result: '', error: `could not start the credential proxy: ${err instanceof Error ? err.message : String(err)}` };
  }
  return runChild(bin, args, cwd, timeoutMs, env, proxiedEnv(env, proxy.url, token), children, onSpawn, warn, proxy);
}

function runChild(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  /** The environment as built, real login included: only its secrets are read from it, for blanking. */
  built: NodeJS.ProcessEnv,
  /** What the child gets: `built`, or proxiedEnv of it. */
  env: NodeJS.ProcessEnv,
  children: Set<ChildProcess>,
  onSpawn: (child: ChildProcess) => () => void,
  warn: (line: string) => void,
  proxy: CredentialProxy | undefined,
): Promise<RunResult> {
  return new Promise((resolve) => {
    // A fresh, empty gh config dir for this one run, so no signed-in gh state can be found under HOME.
    // And npm's cache for this one run, writable inside the sandbox (see NPM_CACHE_PREFIX for why). The real path, because the
    // sandbox matches paths after symlinks are resolved (macOS's temp folder is a symlink).
    let ghDir: string;
    let npmDir = '';
    let claudeDir = '';
    let xdgDir = '';
    try {
      ghDir = mkdtempSync(join(tmpdir(), 'bulig-gh-'));
    } catch (err) {
      void (proxy ? proxy.close() : Promise.resolve()).finally(() => resolve({ ok: false, result: '', error: `could not make a temp dir: ${(err as Error).message}` }));
      return;
    }
    // Never rejects (removeRunDir, and close() never rejects), so no caller below needs to guard it. The run token dies first.
    const cleanup = async () => {
      proxy?.revoke();
      await Promise.all([
        proxy?.close(),
        removeRunDir(ghDir, warn),
        npmDir ? removeRunDir(npmDir, warn) : undefined,
        claudeDir ? removeRunDir(claudeDir, warn) : undefined,
        xdgDir ? removeRunDir(xdgDir, warn) : undefined,
      ]);
    };
    try {
      npmDir = mkdtempSync(join(tmpdir(), NPM_CACHE_PREFIX));
      npmDir = realpathSync(npmDir);
      // Claude Code's own folder for this run only (see CLAUDE_CONFIG_PREFIX), when it logs in from the environment.
      if (logsInFromEnv(env)) claudeDir = realpathSync(mkdtempSync(join(tmpdir(), CLAUDE_CONFIG_PREFIX)));
      // The stage's tools' config folder for this run only (see XDG_CONFIG_PREFIX), unless passEnv named one.
      if (!env.XDG_CONFIG_HOME) xdgDir = realpathSync(mkdtempSync(join(tmpdir(), XDG_CONFIG_PREFIX)));
    } catch (err) {
      void cleanup().finally(() => resolve({ ok: false, result: '', error: `could not make a temp dir: ${(err as Error).message}` }));
      return;
    }
    let child: ChildProcess;
    try {
      const childEnv = withStageConfig(withNpmCache(hardenEnv(env, ghDir), npmDir), xdgDir);
      const writable = withRunWritable(withReadsDenied(args, env, claudeDir), npmDir);
      child = spawn(bin, xdgDir ? withRunWritable(writable, xdgDir) : writable, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: claudeDir ? withClaudeConfig(childEnv, claudeDir) : childEnv, detached: true });
    } catch (err) {
      void cleanup().finally(() => resolve({ ok: false, result: '', error: `could not start ${bin}: ${(err as Error).message}` }));
      return;
    }
    children.add(child);
    const untrack = onSpawn(child);
    const parser = new OutputParser([...new Set([...secretValuesOf(built), ...secretValuesOf(env)])]);
    let stderr = '';
    let timedOut = false;
    let trace: string[] = [];
    let settled = false;
    // The run always resolves, whatever the bookkeeping or the cleanup does: `settled` is set first, so a run whose resolve was
    // skipped would hang for good. And nothing may escape: this runs in the child's 'close' listener, where a throw (or a rejection)
    // ends the process.
    // THE SWEEP (#75): Claude has closed, but something it started can still be running in its process group: a command that let go
    // of the run's stdout and ignores SIGTERM outlives the close, and in a probe it wrote the npm cache back after it was removed. So
    // the whole group gets SIGKILL, and the folders go only once the group is empty (or GROUP_GONE_MS has passed, which is said).
    const done = (r: RunResult) => {
      if (settled) return;
      settled = true;
      void (async () => {
        try {
          try {
            clearTimeout(timer);
            children.delete(child);
            signalGroup(child, 'SIGKILL');
            if (!(await groupGone(child, GROUP_GONE_MS))) warn(`worker-claude-code: processes of the run (group ${child.pid}) still alive ${GROUP_GONE_MS} ms after SIGKILL; removing its folders anyway`);
            await cleanup();
            untrack();
          } finally {
            resolve(r);
          }
        } catch (err) {
          try {
            warn(`worker-claude-code: after a run: ${err instanceof Error ? err.message : String(err)}`);
          } catch {
            // nothing more to do
          }
        }
      })();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        trace = parser.timeline(); // before the kill, which ends every open call
      } catch {
        // the log is a help, the kill below is the limit
      }
      signalGroup(child, 'SIGTERM');
      setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS).unref();
    }, timeoutMs);
    child.stdout!.on('data', (d: Buffer) => parser.write(d));
    // Only the start of stderr is ever shown, so only that is kept.
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < STDERR_KEEP) stderr += d.toString('utf8', 0, STDERR_KEEP);
    });
    child.on('error', (err) => done({ ok: false, result: '', error: `could not start ${bin}: ${err.message}` }));
    child.on('close', (code) => {
      if (timedOut) {
        // To this host's log only, never in the error: the commands are the model's words, and the error is shown in chat as Bulig's own.
        try {
          const limit = Math.round(timeoutMs / 1000);
          for (const line of trace) warn(`worker-claude-code: ${basename(cwd)} timed out after ${limit}s: ${line}`);
        } catch {
          // a logger that throws must not keep the run from ending
        }
        return done({ ok: false, result: '', error: `timed out after ${Math.round(timeoutMs / 1000)}s` });
      }
      const parsed = parser.finish();
      if (code !== 0) {
        const why = clipText(stderr.trim(), 300) || parsed.error || 'no output';
        return done({ ok: false, result: parsed.result, error: `claude exited with code ${code}: ${why}` });
      }
      done(parsed);
    });
  });
}

// ----- packages, installed before a stage (ADR 0013) -----
//
// WHERE THIS RUNS, AND WHAT THAT MEANS. Claude's own sandbox (Seatbelt or bubblewrap) is something Claude Code puts around the Bash tool
// of one `claude` session. It cannot be asked to run one command, so a step that runs before Claude starts runs in the worker's own
// context: the worker's user, and whatever network the worker has (on the server the worker unit may reach the public internet,
// GitHub included; a `bulig worker` on a Mac has no fence at all). Running the install through a `claude` session instead would spend a
// model call on a fixed step and put the install back in the stage's hands, which is what ADR 0013 moves out of it. So nothing about
// the repository is trusted here. The install is made safe by what it is given, not by where it runs:
//  - only package.json and package-lock.json are copied, as text read through a symlink-refusing open, into a fresh folder with no
//    .npmrc, so no repository config (git=, proxy, a scoped registry, a script shell) exists for npm to read;
//  - both files are checked first, and anything npm could fetch or run from them that is not a plain registry package is refused;
//  - npm gets a bare environment (no Claude login, no tokens, HOME in the run's folder), two different empty npmrc files, its own
//    cache, git replaced by /bin/false, no proxy, a registry it cannot reach, and never runs a lifecycle script;
//  - node_modules is moved into the job folder only if it is absent or a real folder there, and git says it ignores it.

export const DEFAULT_INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
/** The largest package-lock.json the worker will read. */
const MAX_LOCKFILE_BYTES = 32 * 1024 * 1024;
/** Never runs a lifecycle script: the repository is not trusted, and `npm ci` would run its install and prepare scripts as this user. */
export const NPM_CI_ARGS = ['ci', '--ignore-scripts', '--no-audit', '--no-fund'];

/**
 * The registry npm is given: a loopback address nothing listens on. Every lock entry the checks accept carries its own full https
 * `resolved` URL (kept as written by replace-registry-host=never), so npm never needs a registry. Anything npm would look up by name (a missing
 * peer, a packument, a folder from a tarball npm unpacks) fails there instead of reaching the public registry without a hash from the
 * lockfile. This is a second layer: it does not stop a full URL, so a parent that bundles is refused unless npm skips it (`bundleRefusal`).
 */
export const UNREACHABLE_REGISTRY = 'http://127.0.0.1:9/';

export interface InstallCommand {
  bin: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
}
export type InstallResult = { ok: true } | { ok: false; error: string };
/** Runs the install command. Injected in tests. `onSpawn` hands the child to the caller, which gives back what to call when it is gone. */
export type InstallRunner = (cmd: InstallCommand, onSpawn?: (child: ChildProcess) => () => void) => Promise<InstallResult>;

export interface InstallOptions {
  /** False leaves installing to the stage. Default true. */
  enabled?: boolean | undefined;
  timeoutMs?: number | undefined;
  /** The config's allowDomains: hosts a lockfile may take packages from besides the npm registry. A GitHub host never counts. */
  allowDomains?: readonly string[] | undefined;
  /** The environment the install's own is built from. Default process.env. Only the basics (PATH, ...) pass; HOME does not. */
  env?: NodeJS.ProcessEnv | undefined;
  runner?: InstallRunner | undefined;
  onSpawn?: ((child: ChildProcess) => () => void) | undefined;
  log?: { info(line: string): void; warn(line: string): void } | undefined;
  /** The folder's git directory, pinned before the stage (gitPinBeforeRun). Without one it is pinned here, from the folder as it is now. */
  pin?: GitPin | undefined;
}
/**
 * What happened. `why` is a short fixed phrase and `note` is the one sentence put at the end of the stage's prompt. Both are built from fixed
 * words only: nothing the repository or npm wrote (a package name, a host, an error line) goes into a prompt.
 */
export interface InstallOutcome {
  status: 'installed' | 'skipped' | 'failed';
  why: string;
  note: string;
}

/** The stage's prompt with the install's one-line result added at the end, so the stage is told what is true and not what was hoped. */
export function withInstallNote(prompt: string, outcome: InstallOutcome): string {
  return `${prompt.replace(/\s+$/, '')}\n\nNote from Bulig: ${outcome.note}\n`;
}

/**
 * Tells a stage how long it has. On 28 Dec 2026 a build ran into the limit on a plan that asked for repeated runs under load: neither
 * the plan nor the build had been told there was one, and the work of a stage that is stopped is not used.
 */
export function withTimeNote(prompt: string, timeoutMs: number): string {
  const min = timeoutMs / 60_000;
  // Never more than there is: a limit that is no whole number of minutes is given in seconds, rounded down.
  const limit = Number.isInteger(min) && min > 0 ? `${min} minute${min === 1 ? '' : 's'}` : `${Math.floor(timeoutMs / 1000)} seconds`;
  return `${prompt.replace(/\s+$/, '')}\n\nTime limit from Bulig: this stage is stopped after ${limit}, and then its work is not used. The other stages of the job have a limit like it. Do the task and its main check first. Do extra proof (repeated runs, runs under load, undoing the change to see a test fail) only if it fits well inside the limit, even if a plan asks for it, and say what you left out. If you are writing a plan, ask for no more than fits.\n`;
}

/** An install of the stage's own can leave a file (pnpm's store) that the commit step or the pull request then trips over. */
const INSTALL_YOURSELF = 'If you need packages, install them yourself, and then delete what the install left here that git does not ignore and the task does not ask for (`.pnpm-store`, for one).';
const NOT_INSTALLED = (why: string) => `Bulig did not install packages (${why}). node_modules may be missing or out of date. ${INSTALL_YOURSELF}`;

/** A registry version, range or tag: no colon and no slash, so no URL, git spec, file path or GitHub shorthand. */
const RANGE_SPEC = /^[A-Za-z0-9.\-+^~<>=|*$\s]*$/;
/** `npm:name@range`: an alias, which still resolves in the registry. */
const ALIAS_SPEC = /^npm:(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+@[A-Za-z0-9.\-+^~<>=|*\s]*$/;
const PLAIN_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const INTEGRITY = /^sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2}(?:\s+sha(?:1|256|384|512)-[A-Za-z0-9+/]+={0,2})*$/;
const NAME_PART = /^[A-Za-z0-9._~-]+$/;
/**
 * The ONLY keys a lock entry may carry. npm acts on keys it finds there (`inBundle` and `hasShrinkwrap` make it take a source from somewhere
 * the checks below do not look, `link` and `bundleDependencies` make it read local folders), and a list of the bad ones would miss the next
 * one, so anything not named here refuses the whole install (`inBundle` and `bundleDependencies` are allowed on a non-root entry only in the
 * narrow form `bundleRefusal` checks, and never on the root). All of these are either checked below (version, resolved, integrity, the specs)
 * or only describe the package. `hasInstallScript` is allowed because no script runs (--ignore-scripts); `name` is allowed on a
 * non-root entry because npm writes it for an `npm:` alias, and it must be a package name; `libc` is what npm writes next to os and cpu.
 */
const LOCK_ENTRY_FIELDS = new Set([
  'name', 'version', 'resolved', 'integrity', 'dev', 'optional', 'devOptional', 'peer', 'license', 'engines', 'os', 'cpu', 'libc', 'bin',
  'dependencies', 'optionalDependencies', 'peerDependencies', 'peerDependenciesMeta', 'funding', 'deprecated', 'hasInstallScript',
]);
/** The root entry (key "") also carries the project's own devDependencies, and never `inBundle` or `bundleDependencies`. */
const LOCK_ROOT_FIELDS = new Set([...LOCK_ENTRY_FIELDS, 'devDependencies']);
/** A package that is not the root may also say it bundles packages (`bundleDependencies`) or is bundled (`inBundle`), under the rules in `bundleRefusal`. */
const LOCK_PACKAGE_FIELDS = new Set([...LOCK_ENTRY_FIELDS, 'inBundle', 'bundleDependencies']);
const PACKAGE_NAME = /^(?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+$/;
/** The fields of a manifest or a lock entry whose values are specs npm would resolve. */
const SPEC_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies', 'overrides'];

/** True when `host` is one of `allowed`: the same name, or under a `*.` entry. */
function hostAllowed(host: string, allowed: readonly string[]): boolean {
  const h = host.toLowerCase();
  return allowed.some((a) => {
    const d = a.toLowerCase();
    return d.startsWith('*.') ? h.endsWith(d.slice(1)) : h === d;
  });
}

/** The hosts a lockfile may take packages from: the stage's own list without Anthropic's API (nothing is installed from there). */
const allowedInstallHosts = (extra: readonly string[] | undefined): string[] => allowedDomains(extra).filter((d) => d !== 'api.anthropic.com');

/** Every string under `value` is a registry spec (an object is walked, so nested overrides count). */
function specsOk(value: unknown): boolean {
  if (typeof value === 'string') return RANGE_SPEC.test(value) || ALIAS_SPEC.test(value);
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return Object.values(value).every(specsOk);
  return false;
}

/** `node_modules/a`, `node_modules/@s/a`, `node_modules/a/node_modules/b`: names only, no `.` or `..`, nothing outside node_modules. */
function lockKeyOk(key: string): boolean {
  if (!key.startsWith('node_modules/')) return false;
  const parts = key.split('node_modules/').slice(1);
  return parts.every((part, i) => {
    const name = i < parts.length - 1 ? (part.endsWith('/') ? part.slice(0, -1) : '') : part;
    const pieces = name.split('/');
    const scoped = name.startsWith('@');
    return name !== '' && pieces.length === (scoped ? 2 : 1) && pieces.every((p, j) => (scoped && j === 0 ? NAME_PART.test(p.slice(1)) : NAME_PART.test(p)) && p !== '.' && p !== '..');
  });
}

const BUNDLED_NO = 'package-lock.json has a bundled package the install does not accept';
const BUNDLE_FORM_NO = 'package-lock.json has bundled dependencies in a form the install does not accept';
const BUNDLE_PLATFORM_NO = 'package-lock.json has a package that bundles dependencies and would be installed on this machine';

/** The own keys of `e[field]` when it is a plain object (a dependency list), else none. */
const depNames = (e: Record<string, unknown>, field: string): string[] => {
  const v = e[field];
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? Object.keys(v) : [];
};

/** True when the parent `pe` bundles the package called `name`: it is in the list, or the parent says `true` and it is one of its own `dependencies` (not optionalDependencies: npm 10.9.9 fetches those from the registry). */
function bundlesByName(pe: Record<string, unknown>, name: string): boolean {
  const bd = pe.bundleDependencies;
  if (Array.isArray(bd)) return bd.includes(name);
  return bd === true && depNames(pe, 'dependencies').includes(name);
}

/** The platform npm checks a lock entry's `os` and `cpu` against: this process's, since the worker runs npm on the same machine. */
export interface InstallPlatform {
  os: string;
  cpu: string;
}
const HOST_PLATFORM: InstallPlatform = { os: process.platform, cpu: process.arch };

/** True when `list` is a non-empty list of plain names (no `!` negation, no `any`) that does not name `value`: npm's platform check fails for it. */
const excludes = (list: unknown, value: string): boolean =>
  Array.isArray(list) && list.length > 0 && list.every((v) => typeof v === 'string' && v !== '' && v !== 'any' && !v.startsWith('!')) && !list.includes(value);

/**
 * The two bundle keys a non-root lock entry may carry.
 * - `bundleDependencies` only on an entry npm skips on this machine without fetching it: `optional: true`, and an `os` or `cpu` list that
 *   leaves out this platform (Tailwind's `@tailwindcss/oxide-wasm32-wasi` says `cpu: ["wasm32"]`). A parent that bundles is otherwise
 *   unpacked, and its tarball decides what else npm installs: every folder in its node_modules is moved into the tree, bundled or not, and a
 *   lockfile it ships gives those folders their own `resolved` URLs, any host, no hash. The checker cannot see inside the tarball, so any
 *   bundling parent npm would install here is refused. The form must also be a list of package names, or `true` on an entry that has
 *   `dependencies`.
 * - `inBundle` is `true`, the entry has no `resolved` and no `integrity`, and the first package below its nearest ancestor that is not itself
 *   `inBundle` is one that ancestor bundles: named in its list, or with `true` one of its `dependencies`. Entries deeper
 *   under such a package are allowed. The ancestor is a package like any other, so it has an allowed https `resolved` and an integrity hash.
 * npm decides what is bundled from the parent's list (or a dependency edge from a bundled package, which this check does not accept: it is
 * stricter than npm there), not from `inBundle`. A child the parent does
 * not bundle is fetched from the registry by name and lockfile version with no hash from the lock (and `name` picks which package), so it is
 * refused here. A bundled child that is missing from the tarball is not fetched at all; it is simply absent.
 * Returns a refusal, or undefined.
 */
function bundleRefusal(key: string, e: Record<string, unknown>, packages: Record<string, unknown>, host: InstallPlatform): { why: string; detail: string } | undefined {
  const bd = e.bundleDependencies;
  if (bd !== undefined && bd !== true && !(Array.isArray(bd) && bd.every((n) => typeof n === 'string' && PACKAGE_NAME.test(n)))) return { why: BUNDLE_FORM_NO, detail: key };
  if (bd === true && depNames(e, 'dependencies').length === 0) return { why: BUNDLE_FORM_NO, detail: `${key}: true with no dependencies` };
  if (bd !== undefined && !(e.optional === true && (excludes(e.os, host.os) || excludes(e.cpu, host.cpu)))) return { why: BUNDLE_PLATFORM_NO, detail: `${key}: npm would install it on ${host.os}/${host.cpu}` };
  if (e.inBundle === undefined) return undefined;
  if (e.inBundle !== true) return { why: BUNDLED_NO, detail: `${key}: inBundle is not true` };
  if (e.resolved !== undefined || e.integrity !== undefined) return { why: BUNDLED_NO, detail: `${key}: bundled but names its own source` };
  const SEP = '/node_modules/';
  let at = key;
  for (;;) {
    const cut = at.lastIndexOf(SEP);
    if (cut === -1) return { why: BUNDLED_NO, detail: `${key}: no package bundles it` };
    at = at.slice(0, cut);
    const parent = packages[at];
    if (typeof parent !== 'object' || parent === null || Array.isArray(parent)) continue;
    const pe = parent as Record<string, unknown>;
    if (pe.inBundle === true) continue;
    const first = key.slice(at.length + SEP.length).split(SEP)[0]!;
    return bundlesByName(pe, first) ? undefined : { why: BUNDLED_NO, detail: `${key}: the package above it does not bundle ${first}` };
  }
}

export interface InstallRefusal {
  /** A fixed phrase, safe to put in a prompt. */
  why: string;
  /** What exactly, for the log only. */
  detail: string;
}

/**
 * Check the two files before anything is run from them. Refuses (returns why) anything npm could fetch or run that is not a plain package
 * from an allowed https host with an integrity hash: a git, URL, file or link spec anywhere, a workspace or bundled dependencies in
 * package.json or on the root lock entry, any lock entry key that is not on LOCK_PACKAGE_FIELDS (so no hasShrinkwrap, link, extraneous), an
 * `inBundle` or `bundleDependencies` outside the narrow form `bundleRefusal` describes, a package (bundled ones apart) without a
 * `resolved` that is https on an allowed host plus an integrity hash, a `version` that is not a plain version, a lock entry outside
 * node_modules, a lockfile older than version 2 (version 1 keeps its tree in a `dependencies` section that is not checked here).
 * Undefined when both are fine.
 */
export function checkInstallFiles(packageJson: string, lockfile: string, allowed: readonly string[], host: InstallPlatform = HOST_PLATFORM): InstallRefusal | undefined {
  let pkg: unknown;
  let lock: unknown;
  try {
    pkg = JSON.parse(packageJson);
    lock = JSON.parse(lockfile);
  } catch {
    return { why: 'package.json or package-lock.json is not valid JSON', detail: 'JSON.parse failed' };
  }
  const obj = (v: unknown): Record<string, unknown> | undefined => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  const manifest = (v: Record<string, unknown>, where: string, bundleOk = false): InstallRefusal | undefined => {
    if (v.workspaces !== undefined) return { why: 'package.json uses workspaces', detail: where };
    if (!bundleOk && (v.bundleDependencies !== undefined || v.bundledDependencies !== undefined)) return { why: 'package.json bundles dependencies', detail: where };
    for (const f of SPEC_FIELDS) if (v[f] !== undefined && !specsOk(v[f])) return { why: 'a dependency is not a plain registry version', detail: `${where} ${f}` };
    return undefined;
  };
  const p = obj(pkg);
  const l = obj(lock);
  if (!p || !l) return { why: 'package.json or package-lock.json is not an object', detail: 'not an object' };
  const bad = manifest(p, 'package.json');
  if (bad) return bad;
  const packages = obj(l.packages);
  if (!packages || (l.lockfileVersion !== 2 && l.lockfileVersion !== 3)) return { why: 'package-lock.json is not lockfile version 2 or 3', detail: `lockfileVersion ${String(l.lockfileVersion)}` };
  for (const [key, raw] of Object.entries(packages)) {
    const e = obj(raw);
    if (!e) return { why: 'package-lock.json has an entry that is not an object', detail: key };
    const extra = Object.keys(e).find((k) => !(key === '' ? LOCK_ROOT_FIELDS : LOCK_PACKAGE_FIELDS).has(k));
    if (extra !== undefined) return { why: 'package-lock.json has a field the install does not accept', detail: `${key || '(root)'}: ${extra}` };
    const spec = manifest(e, key || '(root)', key !== '');
    if (spec) return spec;
    if (key === '') continue;
    if (!lockKeyOk(key)) return { why: 'package-lock.json has an entry outside node_modules', detail: key };
    const bundle = bundleRefusal(key, e, packages, host);
    if (bundle) return bundle;
    if (e.name !== undefined && !(typeof e.name === 'string' && PACKAGE_NAME.test(e.name))) return { why: 'package-lock.json has a package with a name that is not a package name', detail: key };
    if (typeof e.version !== 'string' || !PLAIN_VERSION.test(e.version)) return { why: 'package-lock.json has a version that is not a plain version', detail: key };
    // Every package: an https URL on an allowed host, and an integrity hash. The one exception is a bundled package (`inBundle`, checked above by
    // `bundleRefusal`): it has neither, because npm takes it out of the tarball of the parent that bundles it (which has both) and fetches
    // nothing else for it.
    if (e.inBundle === true) continue;
    let url: URL;
    try {
      url = new URL(String(e.resolved));
    } catch {
      return { why: 'package-lock.json has a package with no usable source', detail: key };
    }
    if (url.protocol !== 'https:' || url.username || url.password) return { why: 'package-lock.json names a package source that is not allowed', detail: `${key}: ${url.protocol}` };
    if (!hostAllowed(url.hostname, allowed)) return { why: 'package-lock.json names a package source that is not allowed', detail: `${key}: ${url.hostname}` };
    if (typeof e.integrity !== 'string' || !INTEGRITY.test(e.integrity)) return { why: 'package-lock.json has a package with no integrity hash', detail: key };
  }
  return undefined;
}

/**
 * The environment `npm ci` gets. Only the basics pass (never Claude's login, a token, or what the config let through for Claude), and HOME is
 * the run's own folder. npm reads two config files besides the project's, so each is its own empty file (npm refuses to start when both
 * name one). Git is /bin/false, so a git spec cannot run anything; no proxy; a registry it cannot reach (UNREACHABLE_REGISTRY); no scripts. The cache is the run's own and
 * is never shared between jobs. The project's .npmrc cannot be overridden by all of this (npm lets it win over the environment for a
 * proxy or a scoped registry), which is why the install runs in a folder that has none.
 */
export function installEnv(source: NodeJS.ProcessEnv, dir: string): NodeJS.ProcessEnv {
  const basics: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && name !== 'HOME' && (ENV_ALLOW.has(name) || ENV_ALLOW_PREFIXES.some((p) => name.startsWith(p)))) basics[name] = value;
  }
  return {
    ...hardenEnv({ ...basics, HOME: join(dir, 'home') }, join(dir, 'gh')),
    npm_config_cache: join(dir, 'cache'),
    npm_config_userconfig: join(dir, 'npmrc-user'),
    npm_config_globalconfig: join(dir, 'npmrc-global'),
    npm_config_git: '/bin/false',
    npm_config_proxy: '',
    npm_config_https_proxy: '',
    npm_config_noproxy: '',
    npm_config_registry: UNREACHABLE_REGISTRY,
    npm_config_replace_registry_host: 'never',
    npm_config_ignore_scripts: 'true',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
}

/** The default runner: npm in its own process group, stopped (SIGTERM, then SIGKILL) at the timeout, and swept once it is done. */
export const spawnInstall: InstallRunner = (cmd, onSpawn) =>
  new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(cmd.bin, cmd.args, { cwd: cmd.cwd, env: cmd.env, stdio: ['ignore', 'ignore', 'pipe'], detached: true });
    } catch (err) {
      resolve({ ok: false, error: `could not start ${cmd.bin}: ${(err as Error).message}` });
      return;
    }
    const untrack = onSpawn?.(child) ?? (() => {});
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const finish = (r: InstallResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void (async () => {
        try {
          // Whatever npm started must be gone before its folder is removed, as for a Claude run (#75).
          signalGroup(child, 'SIGKILL');
          await groupGone(child, GROUP_GONE_MS);
        } finally {
          untrack();
          resolve(r);
        }
      })();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      signalGroup(child, 'SIGTERM');
      setTimeout(() => signalGroup(child, 'SIGKILL'), KILL_GRACE_MS).unref();
    }, cmd.timeoutMs);
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < STDERR_KEEP) stderr += d.toString('utf8');
    });
    child.on('error', (err) => finish({ ok: false, error: `could not start ${cmd.bin}: ${err.message}` }));
    child.on('close', (code, signal) => {
      if (timedOut) return finish({ ok: false, error: `timed out after ${Math.round(cmd.timeoutMs / 1000)}s` });
      if (code === 0) return finish({ ok: true });
      finish({ ok: false, error: `${cmd.bin} ${code === null ? `was stopped by ${signal}` : `exited with code ${code}`}: ${clipText(stderr.trim(), 300) || 'no output'}` });
    });
  });

/**
 * Put the installed node_modules into the job folder. Only onto nothing or onto a real folder, checked again here with lstat (a symlink is
 * never followed: removing it would be fine, but writing through it would not). An existing real folder is replaced, as `npm ci` would.
 * A rename when both are on one disk; a copy that keeps symlinks as they are when they are not. A copy that fails half way is removed.
 */
export async function moveNodeModules(from: string, to: string, renameFn: (from: string, to: string) => Promise<void> = rename): Promise<void> {
  const target = await lstat(to).catch(() => undefined);
  if (target && (target.isSymbolicLink() || !target.isDirectory())) throw new Error('node_modules in the job folder is not a real folder');
  const built = await lstat(from).catch(() => undefined);
  if (!built) {
    // A lockfile with no packages makes no node_modules. An empty one still says "installed", so the next stage does not run npm again.
    if (!target) await mkdir(to);
    return;
  }
  if (!built.isDirectory()) throw new Error('npm did not make a node_modules folder');
  if (target) await rm(to, { recursive: true, force: true });
  try {
    await renameFn(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    try {
      await cp(from, to, { recursive: true, verbatimSymlinks: true });
    } catch (copyErr) {
      await rm(to, { recursive: true, force: true }).catch(() => {});
      throw copyErr;
    }
  }
}

/**
 * Install the packages a stage will need, before Claude starts (ADR 0013). Runs `npm ci --ignore-scripts` on a copy of package.json and
 * package-lock.json in a fresh folder, and moves the node_modules it made into `cwd`, when ALL of these hold: installing is on; `cwd` has
 * both files (no lockfile means no reproducible install); node_modules is absent or a real folder older than the lockfile; both files pass
 * checkInstallFiles; and git says, with exit code 0, that it ignores node_modules (a folder git would count as part of the job's change, or
 * a folder that is not a git one at all, is left alone). Never throws, and a failure is a warning, not a failed stage: the caller runs the
 * stage either way, and tells it what happened with `note`.
 */
export async function installPackages(cwd: string, opts: InstallOptions = {}): Promise<InstallOutcome> {
  const log = opts.log ?? { info() {}, warn() {} };
  const skipped = (why: string, note: string, say?: 'info' | 'warn', detail?: string): InstallOutcome => {
    if (say) log[say](`worker-claude-code: packages not installed in ${cwd}: ${why}${detail ? ` (${detail})` : ''}`);
    return { status: 'skipped', why, note };
  };
  const refuse = (why: string, say: 'info' | 'warn' = 'warn', detail?: string) => skipped(why, NOT_INSTALLED(why), say, detail);
  const failed = (error: string): InstallOutcome => {
    log.warn(`worker-claude-code: package install failed in ${cwd}, the stage runs anyway: ${error}`);
    const coarse = /^timed out/.test(error) ? 'it timed out' : 'it did not finish';
    return { status: 'failed', why: coarse, note: `Bulig tried to install packages and ${coarse}. node_modules may be missing or incomplete. ${INSTALL_YOURSELF}` };
  };
  if (opts.enabled === false) return refuse('installing is switched off', 'info');
  let dir: string | undefined;
  try {
    const pkg = await readWorktreeFile(join(cwd, 'package.json'), MAX_PACKAGE_JSON_BYTES);
    if (!pkg.ok) return pkg.why === 'missing' ? skipped('there is no package.json', 'There is no package.json here, so Bulig installed no packages.') : refuse('package.json could not be read safely', 'warn', pkg.why);
    const lock = await readWorktreeFile(join(cwd, 'package-lock.json'), MAX_LOCKFILE_BYTES);
    if (!lock.ok) return lock.why === 'missing' ? refuse('there is no package-lock.json, and only npm ci is run', 'info') : refuse('package-lock.json could not be read safely', 'warn', lock.why);
    const lockTime = (await lstat(join(cwd, 'package-lock.json'))).mtimeMs;
    const modules = await lstat(join(cwd, 'node_modules')).catch(() => undefined);
    if (modules && (modules.isSymbolicLink() || !modules.isDirectory())) return refuse('node_modules is a symlink or not a folder');
    if (modules && modules.mtimeMs >= lockTime) return skipped('node_modules looked up to date', 'node_modules looked up to date (it is newer than package-lock.json), so Bulig installed no packages.');
    const refusal = checkInstallFiles(pkg.text, lock.text, allowedInstallHosts(opts.allowDomains));
    if (refusal) return refuse(refusal.why, 'warn', refusal.detail);
    // Exit 0 and nothing else: 1 is "not ignored", 128 is "not a git folder" or "beyond a symbolic link".
    // Asked through the folder's pinned git directory, like every other git call in a folder a stage writes to.
    const pin = opts.pin ?? (await pinGitDir(cwd).catch(() => undefined));
    const ignored = pin ? await git(pin, ['check-ignore', '-q', '--', 'node_modules/.package-lock.json']).catch(() => undefined) : undefined;
    if (!ignored || ignored.code !== 0) return refuse('git could not confirm node_modules is ignored');

    dir = realpathSync(mkdtempSync(join(tmpdir(), NPM_CACHE_PREFIX)));
    const project = join(dir, 'project');
    for (const sub of ['project', 'cache', 'gh', 'home']) mkdirSync(join(dir, sub));
    writeFileSync(join(dir, 'npmrc-user'), '');
    writeFileSync(join(dir, 'npmrc-global'), '');
    // The text that was checked, not a second read of the folder: what npm gets is exactly what passed.
    writeFileSync(join(project, 'package.json'), pkg.text);
    writeFileSync(join(project, 'package-lock.json'), lock.text);
    const started = Date.now();
    const result = await (opts.runner ?? spawnInstall)({ bin: 'npm', args: [...NPM_CI_ARGS], cwd: project, env: installEnv(opts.env ?? process.env, dir), timeoutMs: opts.timeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS }, opts.onSpawn);
    if (!result.ok) return failed(result.error);
    await moveNodeModules(join(project, 'node_modules'), join(cwd, 'node_modules'));
    log.info(`worker-claude-code: installed packages in ${cwd} (${Math.round((Date.now() - started) / 100) / 10}s)`);
    return { status: 'installed', why: 'installed', note: 'Bulig installed the packages from package-lock.json before this stage (npm ci, no scripts).' };
  } catch (err) {
    return failed(err instanceof Error ? err.message : String(err));
  } finally {
    if (dir) await removeRunDir(dir, (line) => log.warn(line));
  }
}

export function isRequest(p: unknown): p is StageRequest {
  if (typeof p !== 'object' || p === null) return false;
  const r = p as Record<string, unknown>;
  return (
    typeof r.stage === 'string' &&
    typeof r.prompt === 'string' &&
    typeof r.model === 'string' &&
    typeof r.cwd === 'string' &&
    (r.mode === 'readonly' || r.mode === 'edit') &&
    (r.stageId === undefined || typeof r.stageId === 'string')
  );
}

/** SIGTERM now, SIGKILL after `graceMs` if it is still alive. */
export function terminate(child: ChildProcess, graceMs: number): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  signalGroup(child, 'SIGTERM');
  child.once('exit', () => signalGroup(child, 'SIGKILL')); // sweep anything the run left behind
  setTimeout(() => signalGroup(child, 'SIGKILL'), graceMs).unref();
}

/**
 * True once no process is left in the child's process group, false if one still is after `maxMs`. The group's id is the child's pid
 * (it was started detached), and Linux does not hand that number to a new process while any member of the group is alive. EPERM means
 * the id now belongs to someone else's process, so the run's own group is gone. A child that never got a pid has no group.
 */
async function groupGone(child: ChildProcess, maxMs: number): Promise<boolean> {
  if (child.pid === undefined) return true;
  const until = Date.now() + maxMs;
  for (;;) {
    try {
      process.kill(-child.pid, 0);
    } catch {
      return true; // ESRCH: empty. EPERM: not ours.
    }
    if (Date.now() >= until) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Signal the whole process group. Claude is started in its own group (detached), so its Bash children, and
 * what they start, get the signal too and cannot outlive it to write into a removed worktree.
 */
function signalGroup(child: ChildProcess, sig: NodeJS.Signals): void {
  try {
    if (child.pid !== undefined) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try {
      child.kill(sig);
    } catch {
      // already gone
    }
  }
}

/**
 * The worker's screen on one finished run (ADR 0017 point 5), the same for the in-process worker and the remote client. `payload` is
 * what would be sent. `start` is given only when the stage's changes go out with it (a completed edit stage): then they are read and
 * screened too, and changes that cannot be read refuse. `pin` is the folder's GitPin, made before the stage and checked after it
 * (gitPinAfterRun); changes to read with no pin refuse too.
 */
export async function screenRun(payload: Record<string, unknown>, pin: GitPin | undefined, start: StageStart | undefined, held: { known: readonly string[]; canaries: readonly string[] }, fn?: ScreenFn): Promise<ScreenVerdict> {
  let changes: StageChanges | undefined;
  if (start?.git) {
    if (!pin) return uncheckedRefusal();
    try {
      changes = await stageChanges(pin, start.head);
    } catch {
      return uncheckedRefusal();
    }
  }
  return screenStage(payload, changes, held, fn);
}

/**
 * THE FOLDER'S GIT DIRECTORY, PINNED AROUND A STAGE (the review of #157, finding 1). A stage can write to its folder, and a worktree's
 * `.git` is a file there: pointed at a git directory of the stage's own, it would make every later git call (the changed-files list,
 * the screen, the patch, the github plugin's commit) run that directory's filters or hooks outside the sandbox. So the git directory
 * is read before the stage, every later call names it, and after the stage `.git` must be exactly what it was, or the stage is refused.
 *
 * Before the stage: the folder's GitPin, or undefined for a folder that is not a git work folder. Throws GitDirError when `.git` cannot
 * be trusted even now (for a `<repo>/.worktrees/<id>` folder, one that does not point into its repository): the stage does not start.
 */
export async function gitPinBeforeRun(cwd: string, repo?: string): Promise<GitPin | undefined> {
  try {
    return await pinGitDir(cwd, repo === undefined ? {} : { repo });
  } catch (err) {
    if (err instanceof GitDirError && err.problem === 'absent') return undefined;
    throw err;
  }
}

/**
 * After the stage: undefined when the folder's `.git` is what it was before (and no git repository was left on a submodule path), or
 * the reason it is not. A folder that had no `.git` must still have none. Never throws: a check that cannot be made is a reason too.
 * With a reason, the caller runs no git command in the folder and sends only a refusal.
 */
export async function gitPinAfterRun(pin: GitPin | undefined, cwd: string): Promise<string | undefined> {
  if (!pin) return existsSync(join(cwd, '.git')) ? 'the stage made a .git in a folder that had none' : undefined;
  try {
    await checkGitPin(pin);
    return undefined;
  } catch (err) {
    return err instanceof GitDirError ? err.message : "the folder's .git could not be checked";
  }
}

/**
 * What the worker sends for a screened result: on a refusal only `{ stage, error, screen }`, where `error` is built from the note and
 * nothing the stage wrote is in it; on a flag the payload with the note added (and a failed run's `error` blanked of anything
 * token-shaped, since that text is only for a person); otherwise the payload as it is.
 */
export function screenedPayload(type: 'stage.completed' | 'stage.failed', stage: string, payload: Record<string, unknown>, verdict: ScreenVerdict): { type: 'stage.completed' | 'stage.failed'; payload: Record<string, unknown> } {
  if (verdict.action === 'refuse') return { type: 'stage.failed', payload: { stage, error: refusalError(verdict.note), screen: verdict.note } };
  if (verdict.action === 'send') return { type, payload };
  const p = type === 'stage.failed' && typeof payload.error === 'string' ? { ...payload, error: blankTokens(payload.error) } : payload;
  return { type, payload: { ...p, screen: verdict.note } };
}

/**
 * The timing settings: the least, the most and the default of each. The upper limits keep every timer, what is added to it included
 * (RUN_TOKEN_MARGIN_MS, the last wait in stop()), below the 2^31 - 1 ms Node can wait: a longer timer fires at once.
 */
const TIMINGS = {
  timeoutMs: [1, 86_400_000, DEFAULT_TIMEOUT_MS],
  stopGraceMs: [0, 3_600_000, STOP_GRACE_MS],
  installTimeoutMs: [1, 86_400_000, DEFAULT_INSTALL_TIMEOUT_MS],
} as const;
type Timing = keyof typeof TIMINGS;

/**
 * Every timing setting, checked. Only a setting that is left out gets its default; anything but a whole number in range is refused by
 * name. Exported so `bulig worker`, which reads the same config, refuses the same values.
 */
export function readTimings(cfg: Readonly<Record<string, unknown>>): Record<Timing, number> {
  const read = (key: Timing): number => {
    const [min, max, byDefault] = TIMINGS[key];
    const v = cfg[key];
    if (v === undefined) return byDefault;
    if (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max) return v;
    // inspect for the rest: JSON shows NaN and Infinity as null.
    const shown = typeof v === 'string' ? JSON.stringify(v) : inspect(v, { depth: 0, breakLength: Infinity });
    throw new Error(`worker-claude-code: ${key} must be a whole number from ${min} to ${max}, not ${clipText(shown, 100)}`);
  };
  return { timeoutMs: read('timeoutMs'), stopGraceMs: read('stopGraceMs'), installTimeoutMs: read('installTimeoutMs') };
}

/**
 * A worker. Each one tracks its own Claude processes, so stop() ends exactly those and nothing else.
 * The default export is one shared instance for normal use.
 */
export function createWorker(deps: { installRunner?: InstallRunner; /** The screen to use. Tests swap it (one that throws, a control with none). */ screen?: ScreenFn } = {}) {
  const children = new Set<ChildProcess>();
  /** The running Claude processes of each job, so cancelling one job ends only its own. */
  const byJob = new Map<string, Set<ChildProcess>>();
  /** Children that were ended because their job was cancelled or failed. */
  const ended = new WeakSet<ChildProcess>();
  /**
   * Stages that have been asked for and have no Claude process yet, per job. A cancel that arrives in this gap finds no
   * child to stop, and the status the stage handler read just before may be older than the cancel, so the cancel is noted here.
   */
  const starting = new Map<string, number>();
  /** Jobs that were cancelled or failed while one of their stages was starting. Cleared when the last starting stage is through. */
  const endedWhileStarting = new Set<string>();
  let stopping = false;
  let graceMs = STOP_GRACE_MS;

  return definePlugin({
    manifest: {
      name: 'worker-claude-code',
      version: '0.1.0',
      sdk: '1',
      description: 'Runs one fresh Claude Code session per stage, inside the job worktree.',
      provides: { stages: ['*'] },
      subscribes: ['stage.requested', 'stage.assigned', 'job.status'],
      emits: ['stage.completed', 'stage.failed'],
      needs: ['claude.run', 'fs.worktree'],
    },
    register(ctx) {
      ctx.require('claude.run');
      ctx.require('fs.worktree');
      const cfg = ctx.config as WorkerConfig;
      // First, so a refused start leaves this instance as it was.
      const { timeoutMs, stopGraceMs, installTimeoutMs } = readTimings(ctx.config);
      const dropped = droppedSourcesWarning(cfg.extraArgs);
      if (dropped) ctx.log.warn(`worker-claude-code: ${dropped}`);
      const bin = cfg.claudeBin ?? 'claude';
      graceMs = stopGraceMs;
      stopping = false;

      // A job that was cancelled or failed must not keep a Claude running in its worktree: the worktree is removed
      // when the job ends, and a live child would write into it, or recreate it, after that.
      ctx.on('job.status', (event: BuligEvent) => {
        const to = (event.payload as { to?: string } | null)?.to;
        if (!event.jobId || (to !== 'cancelled' && to !== 'failed')) return;
        if (starting.has(event.jobId)) endedWhileStarting.add(event.jobId);
        for (const child of byJob.get(event.jobId) ?? []) {
          ended.add(child);
          terminate(child, graceMs);
        }
      });

      // Both are subscribed either way (the manifest says so); which one counts depends on where stages come from.
      const behindGateway = cfg.via === 'gateway';
      const onStage = async (event: BuligEvent) => {
        const req = event.payload;
        // Behind the gateway, a stage that went to a remote worker is not this worker's.
        if (behindGateway && (req as { workerId?: unknown } | null)?.workerId !== 'local') return;
        if (!isRequest(req)) {
          ctx.emit('stage.failed', { stage: 'unknown', error: 'stage.requested payload is missing a field' }, event.jobId);
          return;
        }
        if (stopping) return; // shutting down: start nothing. The stage stays running and is picked up on resume.
        const jobId = event.jobId;
        // Note that this stage is starting before reading the job: the read takes time, and a cancel that comes in
        // during it must be able to tell this handler (the job.status handler above sets the flag).
        if (jobId) starting.set(jobId, (starting.get(jobId) ?? 0) + 1);
        let left = false;
        const leave = () => {
          if (!jobId || left) return;
          left = true;
          const n = (starting.get(jobId) ?? 1) - 1;
          if (n > 0) starting.set(jobId, n);
          else {
            starting.delete(jobId);
            endedWhileStarting.delete(jobId);
          }
        };
        try {
          // The base for the changed-file list, fixed before Claude starts (#99), so nothing the stage runs can move it. Read inside the
          // starting window, before the checks below, so a cancel that comes in meanwhile is still seen by them.
          // The folder's git directory, read before Claude starts (gitPinBeforeRun): every git call after the run goes through it.
          let pin: GitPin | undefined;
          try {
            pin = await gitPinBeforeRun(req.cwd);
          } catch (err) {
            ctx.emit('stage.failed', { stage: req.stage, error: `the job folder's .git cannot be trusted, so the stage did not start: ${err instanceof Error ? err.message : String(err)}` }, jobId);
            return;
          }
          const base = await baseBeforeRun(pin, cfg.baseBranch);
          // Where an edit stage starts, for the screen (ADR 0017): the commits it makes and what it changes are read against this.
          const start = req.mode === 'edit' ? await stageStart(pin) : undefined;
          let state: string | undefined;
          try {
            state = jobId ? (await ctx.jobs.get(jobId))?.status : undefined;
          } catch (err) {
            // Shutting down: the stage stays running and is picked up on resume, as for any stage that was cut off.
            if (stopping) return;
            // The store did not answer. Say so and fail the stage, so the pipeline can fail the job instead of waiting on a stage that will never report.
            ctx.emit('stage.failed', { stage: req.stage, error: `could not read the job, so the stage did not start: ${err instanceof Error ? err.message : String(err)}` }, jobId);
            return;
          }
          if (stopping) return; // stop() may have come in while the job was being read
          if (state === 'cancelled' || state === 'failed' || (jobId && endedWhileStarting.has(jobId))) {
            ctx.emit('stage.failed', { stage: req.stage, error: `the job is ${state === 'cancelled' || state === 'failed' ? state : 'ending'}, so the stage did not start` }, jobId);
            return;
          }
          // A request for an attempt that is no longer the running one (the stage finished, or another kernel took it over) is a
          // repeat. Running Claude again would do the same work twice in the same worktree, so nothing starts and nothing is said.
          if (req.stageId !== undefined && jobId) {
            let live: boolean;
            try {
              live = (await ctx.jobs.stages(jobId)).some((s) => s.id === req.stageId && s.status === 'running');
            } catch (err) {
              if (stopping) return;
              ctx.emit('stage.failed', { stage: req.stage, error: `could not read the stages, so the stage did not start: ${err instanceof Error ? err.message : String(err)}` }, jobId);
              return;
            }
            if (stopping) return;
            if (!live) {
              ctx.log.warn(`worker-claude-code: stage ${req.stage} (${req.stageId}) of job ${jobId} is not the running attempt, so no Claude was started`);
              return;
            }
          }
          // Packages go in before Claude starts (ADR 0013). A failed install is a warning and the stage runs anyway. The install is a child of the
          // job like Claude is, so a cancel or a stop ends it, and the stage then does not start.
          // The stage is told what happened (withInstallNote), also when nothing was installed.
          let stageReq: StageRequest = req;
          {
            const installed = await installPackages(req.cwd, {
              pin,
              enabled: cfg.installPackages,
              timeoutMs: installTimeoutMs,
              allowDomains: cfg.allowDomains,
              runner: deps.installRunner,
              log: { info: (line) => ctx.log.info(line), warn: (line) => ctx.log.warn(line) },
              onSpawn: (child) => {
                children.add(child);
                const set = jobId ? (byJob.get(jobId) ?? new Set<ChildProcess>()) : undefined;
                if (jobId && set) {
                  set.add(child);
                  byJob.set(jobId, set);
                }
                return () => {
                  children.delete(child);
                  if (jobId && set) {
                    set.delete(child);
                    if (set.size === 0 && byJob.get(jobId) === set) byJob.delete(jobId);
                  }
                };
              },
            });
            if (stopping) return;
            if (jobId && endedWhileStarting.has(jobId)) {
              ctx.emit('stage.failed', { stage: req.stage, error: 'the job is ending, so the stage did not start' }, jobId);
              return;
            }
            stageReq = { ...req, prompt: withInstallNote(req.prompt, installed) };
          }
          let spawned: ChildProcess | undefined;
          // The environment as built holds the real login; run() hands it to this run's credential proxy and gives the child runToken.
          const childEnv = buildClaudeEnv(process.env, cfg.passEnv);
          const runToken = newRunToken();
          const out = await run(bin, buildArgs({ ...stageReq, prompt: withTimeNote(stageReq.prompt, timeoutMs) }, cfg.extraArgs, cfg.allowDomains), req.cwd, timeoutMs, childEnv, children, (child) => {
            spawned = child;
            if (!jobId) return () => {};
            const set = byJob.get(jobId) ?? new Set<ChildProcess>();
            set.add(child);
            byJob.set(jobId, set);
            // From here the child is in byJob, where a cancel finds it. Nothing runs between the check above and this line.
            leave();
            return () => {
              set.delete(child);
              if (set.size === 0 && byJob.get(jobId) === set) byJob.delete(jobId);
            };
          }, (line) => ctx.log.warn(line), { runToken });
          // Before any git command in the folder: is `.git` still what it was? If not, none runs there, and only a refusal is sent.
          const gitChanged = await gitPinAfterRun(pin, req.cwd);
          // Read after the run, so a package the stage installed counts, and before the checks below, so nothing waits between them and the emit.
          // Left out when it cannot be read: the evidence gate then works as it did without it.
          const repoFacts = out.ok ? await repoFactsOf(req.cwd) : undefined;
          // The kernel's own list of what the job changed (ADR 0012), made here in the job folder, never taken from the stage's output.
          const changed = out.ok && pin && !gitChanged ? await changedPathsOf(pin, base, { note: (m) => ctx.log.debug(`worker-claude-code: no changed files listed for stage ${req.stage}: ${m}`), warn: (m) => ctx.log.warn(`worker-claude-code: could not list the changed files of stage ${req.stage} (${req.stageId ?? 'no id'}), so stage.completed carries none: ${m}`) }) : undefined;
          // A run that was ended by stop() says nothing. The stage stays running, and the next start marks it interrupted.
          if (stopping) return;
          if (spawned && ended.has(spawned)) {
            // Killed because its job ended. Say so, so the stage is closed and cleanup can go ahead.
            ctx.emit('stage.failed', { stage: req.stage, error: 'the job ended, so this run was stopped' }, jobId);
            return;
          }
          // The worker's screen (ADR 0017 point 5): whoever holds a secret checks its own output for it, before anything is sent.
          // The real login is still held (it is in childEnv as built, and the credentials file), and so is the run token: dead now, but
          // still nothing a result should carry.
          const held = { known: [...heldSecrets(childEnv, process.env), runToken], canaries: cfg.canaries ?? [] };
          const payload: Record<string, unknown> = out.ok
            ? { stage: req.stage, ok: true, result: out.result, costUsd: out.costUsd, sessionId: out.sessionId, evidence: out.evidence ?? [], ...(repoFacts && { repoFacts }), ...(changed && { changedPaths: changed.paths, ...(changed.cut && { changedPathsCut: true }) }) }
            : { stage: req.stage, error: out.error ?? 'unknown failure' };
          const verdict: ScreenVerdict = gitChanged ? uncheckedRefusal() : await screenRun(payload, pin, out.ok ? start : undefined, held, deps.screen);
          if (stopping) return;
          const sent = screenedPayload(out.ok ? 'stage.completed' : 'stage.failed', req.stage, payload, verdict);
          if (gitChanged) ctx.log.warn(`worker-claude-code: refused stage ${req.stage} (${req.stageId ?? 'no id'}): ${gitChanged}, so no git command was run in its folder. Only the refusal note was sent.`);
          else if (verdict.action === 'refuse') ctx.log.warn(`worker-claude-code: the screen refused stage ${req.stage} (${req.stageId ?? 'no id'}): ${screenLine(verdict.note)}. Only the refusal note was sent.`);
          else if (verdict.action === 'flag') ctx.log.warn(`worker-claude-code: the screen flagged credential-shaped text in stage ${req.stage} (${req.stageId ?? 'no id'}): ${screenLine(verdict.note)}`);
          ctx.emit(sent.type, sent.payload, event.jobId);
        } finally {
          leave();
        }
      };
      ctx.on(behindGateway ? 'stage.assigned' : 'stage.requested', onStage);
      // The other one is subscribed too, and ignored.
      ctx.on(behindGateway ? 'stage.requested' : 'stage.assigned', () => {});
    },

    /** SIGTERM every running Claude, then SIGKILL whatever is still alive after stopGraceMs. */
    async stop() {
      stopping = true;
      const alive = [...children].filter((c) => c.exitCode === null && c.signalCode === null);
      if (alive.length === 0) return;
      await new Promise<void>((resolve) => {
        let left = alive.length;
        const finished = () => {
          if (--left === 0) {
            for (const c of alive) signalGroup(c, 'SIGKILL'); // sweep anything the runs left behind
            clearTimeout(killTimer);
            clearTimeout(giveUp);
            resolve();
          }
        };
        const killTimer = setTimeout(() => {
          for (const c of alive) signalGroup(c, 'SIGKILL');
        }, graceMs);
        // SIGKILL cannot be ignored, so this only matters if the OS never reports the exit.
        const giveUp = setTimeout(resolve, graceMs + 5000);
        for (const c of alive) {
          c.once('exit', finished);
          signalGroup(c, 'SIGTERM');
        }
      });
    },
  });
}

export default createWorker();
