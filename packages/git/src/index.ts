import { spawn } from 'node:child_process';
import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { GitDirError, isWithin, readPin, sameGitDir, type GitPin } from './pin.ts';

export { GitDirError, isWithin, layoutRepo, readGitDir, type GitDirProblem, type GitPin } from './pin.ts';
export { ChangesError, MAX_CHANGE_BYTES, MAX_PUSH_OBJECTS, MAX_STAGE_COMMITS, addedLines, baseVersions, stageChanges, type StageChanges } from './changes.ts';

// THE way the kernel runs git. Every git command the kernel's plugins run (the github plugin's worktrees, commits, pushes; the worker
// gateway's patches) is built here, so one list says what a repository's own config and the environment may not change. This module
// must stay the only place that builds a git command line for the kernel: a git call made some other way would run a repository's
// fsmonitor, pager, editor, external diff or hook outside every sandbox. (Claude's own git calls run inside Claude's sandbox and are
// not the kernel's.)
//
// The kernel's repositories are kernel-only on the server (no folder is shared with a worker), so their own config is trusted no
// further than this list: anything below that a repo config could set is overridden on the command line, and the command line wins.
//
// A folder a stage has written to is reached through a GitPin (pin.ts): its git directory is named on the command line, so a `.git`
// the stage rewrote is never read, and config the stage could have written (see pinnedConfig) may set only plain data: filter and merge
// drivers are blanked, and a hook, a credential helper or any key not on the allowlist refuses the call.

/** `-c key=value` pairs put in front of every kernel git command. */
export const HARDENING: readonly string[] = [
  // No hook in a hooks folder runs: a job folder is written by a Claude stage. Hooks a config file names (hook.<name>.command, git 2.54)
  // ignore this setting. On a pinned call pinnedConfig refuses them from config a stage could write, switches the rest off by name, and
  // refuses a name it cannot switch off (an empty one, or one with `=`). A call on a folder no stage writes to (the repository itself)
  // reads no config first, so hooks the operator put in that repository's own config or in the global config still run there.
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false', // fsmonitor is a program git runs on status/add
  'core.sshCommand=ssh', // not a program named by a config file
  'core.askPass=', // a program git runs to ask for a password; empty means none (GIT_ASKPASS, kept for remote calls, still wins)
  'core.pager=cat',
  'core.editor=true',
  'sequence.editor=true',
  'gpg.program=gpg',
  'commit.gpgsign=false',
  'tag.gpgSign=false',
  'push.gpgSign=false',
  'log.showSignature=false', // or log runs gpg on every commit it shows
  'protocol.ext.allow=never', // ext:: remotes run commands
  // refs/replace/ is shared by every worktree of a repository, so a stage in any job can write one. Git would then read a commit, tree or
  // blob as another one (a revert would write the replacement's text into a real blob). Every kernel call reads the real objects.
  'core.useReplaceRefs=false',
  // objects/info/commit-graph is a cache of each commit's parents. A stage can write it, and git would believe it over the commits.
  'core.commitGraph=false',
  'advice.graftFileDeprecated=false', // or git prints a hint about HISTORY_ENV's empty grafts file, into the text of our errors
];

/**
 * info/grafts in the shared git directory says what a commit's parents are, whatever the commit says, so a stage that writes one hides a
 * commit from every list of changes. No setting turns it off; naming an empty file does.
 */
const HISTORY_ENV = { GIT_GRAFT_FILE: '/dev/null' } as const;

/**
 * Commands that can run an external diff program named by diff.external or GIT_EXTERNAL_DIFF. An empty `-c diff.external=` does not
 * switch it off (git then tries to run a program called ""), so these get `--no-ext-diff` instead, which does.
 */
const MAY_RUN_EXTERNAL_DIFF = new Set(['diff', 'log', 'show', 'diff-tree', 'diff-files', 'diff-index', 'format-patch']);
/**
 * Commands that can run a textconv program (diff.<driver>.textconv, picked by a `.gitattributes` the stage can write). These get
 * `--no-textconv`: an empty `-c diff.<driver>.textconv=` makes git try to run a program called "", and the driver names are not known.
 */
const MAY_RUN_TEXTCONV = new Set([...MAY_RUN_EXTERNAL_DIFF, 'blame']);

/** Environment variables that change what git runs or where. Dropped from the inherited environment on every call. */
export const DROPPED_ENV = /^(GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_EXEC_PATH|GIT_TEMPLATE_DIR|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG_SYSTEM|GIT_CONFIG_GLOBAL|GIT_PROXY_COMMAND)$/;
/**
 * A call that does not talk to a remote gets only these from the inherited environment, so no token or other secret the kernel holds
 * (GH_TOKEN, a database URL) is in the environment of anything git might start.
 */
const KEPT_LOCAL_ENV = /^(PATH|HOME|USER|LOGNAME|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TMP|TEMP|SYSTEMROOT|SystemRoot|COMSPEC|PATHEXT|WINDIR|GIT_AUTHOR_(NAME|EMAIL|DATE)|GIT_COMMITTER_(NAME|EMAIL|DATE))$/;

export interface KernelGitOptions {
  /**
   * The call talks to a remote (a push or a fetch), or must use the machine user's own identity: the user's global git config is
   * kept, because it holds the credential helper and the author. Everything else runs with no global config at all.
   */
  ambientConfig?: boolean;
  /** Variables added after the inherited ones are cleaned, for example a GIT_INDEX_FILE the caller chose. */
  env?: NodeJS.ProcessEnv;
  /** The environment to start from. Default process.env. */
  baseEnv?: NodeJS.ProcessEnv;
  /** The folder's git directory, named on the command line (--git-dir, --work-tree) so the folder's own `.git` is never read. */
  pin?: GitPin;
  /** More `key=value` settings, put after HARDENING. pinnedConfig's settings go here. */
  config?: readonly string[];
}

/** The full argument list and environment for one kernel git command. Use with any spawner. */
export function kernelGit(args: readonly string[], opts: KernelGitOptions = {}): { args: string[]; env: NodeJS.ProcessEnv } {
  const ambient = opts.ambientConfig === true;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(opts.baseEnv ?? process.env)) {
    if (v === undefined || DROPPED_ENV.test(k) || (!ambient && !KEPT_LOCAL_ENV.test(k))) continue;
    env[k] = v;
  }
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_TERMINAL_PROMPT = '0';
  Object.assign(env, HISTORY_ENV);
  if (!ambient) env.GIT_CONFIG_GLOBAL = '/dev/null';
  const config = [...HARDENING, ...(ambient ? [] : ['credential.helper=']), ...(opts.config ?? [])];
  // The command name is the first word that is not an option or the value of a `-c`.
  const verb = args.findIndex((a, i) => !a.startsWith('-') && args[i - 1] !== '-c');
  const name = verb === -1 ? undefined : args[verb]!;
  const flags = [...(name && MAY_RUN_EXTERNAL_DIFF.has(name) ? ['--no-ext-diff'] : []), ...(name && MAY_RUN_TEXTCONV.has(name) ? ['--no-textconv'] : [])];
  const command = flags.length ? [...args.slice(0, verb + 1), ...flags, ...args.slice(verb + 1)] : [...args];
  const pinned = opts.pin ? [`--git-dir=${opts.pin.gitDir}`, `--work-tree=${opts.pin.workTree}`] : [];
  return { args: [...pinned, ...config.flatMap((c) => ['-c', c]), ...command], env: { ...env, ...opts.env } };
}

/**
 * HARDENING and `config` as GIT_CONFIG_COUNT, GIT_CONFIG_KEY_<n> and GIT_CONFIG_VALUE_<n>, for a program that runs git itself (gh): git
 * reads these like `-c` settings, above every config file, in every git that program starts. The key is everything before the first `=`.
 */
export function gitConfigEnv(config: readonly string[] = []): Record<string, string> {
  const all = [...HARDENING, ...config];
  const env: Record<string, string> = { GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...HISTORY_ENV, GIT_CONFIG_COUNT: String(all.length) };
  all.forEach((kv, n) => {
    const at = kv.indexOf('=');
    env[`GIT_CONFIG_KEY_${n}`] = kv.slice(0, at);
    env[`GIT_CONFIG_VALUE_${n}`] = kv.slice(at + 1);
  });
  return env;
}

export interface GitResult {
  code: number | null;
  stdout: Buffer;
  stderr: string;
  /** True when the output went past `maxOut` and the command was stopped. */
  truncated: boolean;
}

type RunOptions = Omit<KernelGitOptions, 'pin' | 'config'> & { input?: Buffer; maxOut?: number; bin?: string };

/**
 * Run git for the kernel: no shell, the hardening above, at most `maxOut` bytes of output kept. `where` is a folder the kernel trusts
 * (one no stage has written to), or the GitPin of one a stage has: then the call names the pinned git directory and carries
 * pinnedConfig's settings (and is refused when pinnedConfig refuses).
 */
export async function git(where: string | GitPin, args: string[], opts: RunOptions = {}): Promise<GitResult> {
  if (typeof where === 'string') return spawnGit(where, kernelGit(['-c', 'core.quotepath=false', ...args], opts), opts);
  const config = await pinnedConfig(where, opts);
  return spawnGit(where.workTree, kernelGit(['-c', 'core.quotepath=false', ...args], { ...opts, pin: where, config }), opts);
}

function spawnGit(cwd: string, cmd: { args: string[]; env: NodeJS.ProcessEnv }, opts: RunOptions): Promise<GitResult> {
  return new Promise((resolve, reject) => {
    const maxOut = opts.maxOut ?? 16 * 1024 * 1024;
    const child = spawn(opts.bin ?? 'git', cmd.args, { cwd, env: cmd.env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let size = 0;
    let truncated = false;
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > maxOut) {
        if (!truncated) {
          truncated = true;
          child.kill('SIGKILL');
        }
        return;
      }
      out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      if (stderr.length < 4000) stderr += d.toString('utf8');
    });
    child.on('error', reject);
    // 'close', not 'exit': the output is all in by then.
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr: stderr.trim(), truncated }));
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input);
  });
}

export const gitText = (r: GitResult): string => (r.stderr || r.stdout.toString('utf8')).trim().slice(0, 500);

// ----- folders a stage has written to -----

/** Settings that, when config a stage could write sets them, mean a call to a remote must not be made: they choose where credentials go. */
const REMOTE_SETTINGS = /^(credential|url|http|remote)\.|^core\.gitproxy$/i;
const FILTER_KEY = /^filter\.(.+)\.(clean|smudge|process|required)$/i;
const MERGE_DRIVER_KEY = /^merge\.(.+)\.driver$/i;
/** A hook a config file names (git 2.54 and later): `hook.<name>.command` runs on every event `hook.<name>.event` lists. */
const HOOK_KEY = /^hook\.(.*)\.(command|event|enabled)$/i;
/**
 * A driver or hook name that fits in `-c filter.<name>.clean=`: git splits a `-c` at its first `=`, so a name with one cannot be
 * overridden. An empty name is refused too (`[hook ""]` runs, and refusing it fails closed).
 */
const PLAIN_DRIVER = /^[^=\0\r\n]{1,200}$/;
/** The keys HARDENING sets on the command line, where config files cannot undo them. */
const OVERRIDDEN = new Set(HARDENING.map((kv) => kv.slice(0, kv.indexOf('=')).toLowerCase()));
/**
 * The only keys config a stage could write may set, besides the drivers pinnedConfig blanks and the keys HARDENING overrides. Each one
 * is plain data to git: none names a program, a file to include, a hook or an alias. A test runs every key this git knows through
 * stageConfigUse and checks that none that runs a program is on this list.
 */
const STAGE_DATA_KEYS: readonly RegExp[] = [
  // What `git init`, `git clone` and `git sparse-checkout` write.
  /^core\.(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|autocrlf|eol|safecrlf|quotepath|checkstat|trustctime|longpaths|sparsecheckout|sparsecheckoutcone)$/,
  /^index\.sparse$/,
  /^extensions\.(objectformat|compatobjectformat|refstorage|worktreeconfig)$/,
  /^init\.defaultbranch$/,
  /^branch\..+\.(remote|pushremote|merge|rebase)$/,
  // Where a remote is. A call that talks to a remote refuses these anyway (REMOTE_SETTINGS); ext:: URLs are off in HARDENING.
  /^remote\..+\.(url|pushurl|fetch|push|tagopt|mirror|prune)$/,
  // The parts of a merge or diff driver that only name or describe it. Its program (merge.<d>.driver) is blanked; diff programs are refused.
  /^merge\..+\.(name|recursive)$/,
  /^diff\..+\.(binary|xfuncname|wordregex)$/,
];

/**
 * What pinnedConfig does with `key` when config a stage could have written sets it: `blank` a filter or merge driver's program,
 * leave a key HARDENING already `overridden`, let plain `data` through, and `refuse` everything else (a hook, a credential helper,
 * an alias, a textconv, an include, a key this list does not know). An allowlist, so a key a newer git adds is refused until someone
 * reads what it does.
 */
export type StageConfigUse = 'blank' | 'overridden' | 'data' | 'refuse';
export function stageConfigUse(key: string): StageConfigUse {
  const k = key.toLowerCase();
  if (FILTER_KEY.test(k) || MERGE_DRIVER_KEY.test(k)) return 'blank';
  if (OVERRIDDEN.has(k)) return 'overridden';
  if (STAGE_DATA_KEYS.some((r) => r.test(k))) return 'data';
  return 'refuse';
}

/**
 * The `key=value` settings that make a pinned call safe from config a stage could have written. It lists the config git would read for
 * the call (`git config --list --show-scope --show-origin --includes`, which runs nothing) and sorts every key set there.
 *
 * Config a stage could have written: per-worktree config (`config.worktree`), any file inside the work folder or the folder's own git
 * directory (an include pointing there), and, when the git directory itself is inside the work folder (`pin.inside`), the whole local
 * config and everything it includes. Every key from those places goes through stageConfigUse, an allowlist: a filter or merge driver
 * has its programs blanked (`filter.<name>.clean=`, `smudge=`, `process=`, `required=false`, `merge.<name>.driver=`), a key HARDENING
 * sets is left to it, plain data passes, and anything else throws GitDirError('config'), so the call is never made. A remote call
 * (`ambientConfig`) also refuses credential, url, http and remote settings from those places, since keeping them would send the token
 * where the stage chose.
 *
 * Hooks a config file names (`hook.<name>.command`, git 2.54) are not stopped by `core.hooksPath`. From a place a stage could write they
 * are refused like any other unknown key; from a trusted one (the user's global config on a remote call) they are switched off by name
 * with `hook.<name>.enabled=false`, and a name that cannot be written that way (empty, or with `=`) refuses the call, so no hook of any
 * kind runs on a pinned call.
 *
 * The list is read in one git process and the call runs in another. A process a stage left running could change the config in between;
 * the stage sandbox does not let a stage write the config files git reads here (ADR 0017), and that sandbox is what closes the gap.
 */
export async function pinnedConfig(pin: GitPin, opts: Pick<KernelGitOptions, 'ambientConfig' | 'baseEnv'> & { bin?: string } = {}): Promise<string[]> {
  const read = { ambientConfig: opts.ambientConfig, baseEnv: opts.baseEnv, pin };
  const list = await spawnGit(pin.workTree, kernelGit(['config', '--list', '--name-only', '--show-scope', '--show-origin', '--includes', '-z'], read), { maxOut: 4 * 1024 * 1024, bin: opts.bin });
  if (list.code !== 0 || list.truncated) throw new GitDirError('config', `the folder's git config could not be read: ${gitText(list)}`);
  const parts = list.stdout.toString('utf8').split('\0');
  const filters = new Set<string>();
  const merges = new Set<string>();
  const hooks = new Set<string>();
  // Origins as real paths, like the pin's own: a symlinked temp folder must not make a file in the work folder look like one outside it.
  const reals = new Map<string, string>();
  const realOf = async (file: string): Promise<string> => {
    const abs = isAbsolute(file) ? file : resolve(pin.workTree, file);
    if (!reals.has(abs)) reals.set(abs, await realpath(abs).catch(() => abs));
    return reals.get(abs)!;
  };
  const plainName = (name: string) => {
    if (!PLAIN_DRIVER.test(name)) throw new GitDirError('config', "the folder's git config names a driver or hook (an empty name, or one with =) git cannot override, so no git command is run in it");
    return name;
  };
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const [scope, origin, key] = [parts[i]!, parts[i + 1]!, parts[i + 2]!];
    if (scope === 'command') continue; // our own -c settings
    const path = origin.startsWith('file:') ? await realOf(origin.slice(5)) : undefined;
    const untrusted =
      scope === 'worktree' ||
      (pin.inside && scope === 'local') ||
      (path !== undefined && (isWithin(path, pin.workTree) || isWithin(path, pin.gitDir) || (pin.inside && isWithin(path, pin.commonDir))));
    const hook = HOOK_KEY.exec(key);
    if (!untrusted) {
      if (hook) hooks.add(plainName(hook[1]!));
      continue;
    }
    if (opts.ambientConfig && REMOTE_SETTINGS.test(key)) throw new GitDirError('config', `the folder's own git config sets ${key.split('.')[0]} settings, so no call to a remote is made from it`);
    const use = stageConfigUse(key);
    if (use === 'refuse') throw new GitDirError('config', `the folder's own git config sets ${key.slice(0, 200)}, which the kernel does not allow there, so no git command is run in it`);
    if (use !== 'blank') continue;
    const f = FILTER_KEY.exec(key);
    if (f) filters.add(plainName(f[1]!));
    else merges.add(plainName(MERGE_DRIVER_KEY.exec(key)![1]!));
  }
  return [
    ...[...filters].flatMap((n) => [`filter.${n}.clean=`, `filter.${n}.smudge=`, `filter.${n}.process=`, `filter.${n}.required=false`]),
    ...[...merges].map((n) => `merge.${n}.driver=`),
    ...[...hooks].map((n) => `hook.${n}.enabled=false`),
  ];
}

const GITLINK = /^160000 /;

/**
 * Throws GitDirError('nested') when a git repository sits on a submodule path (a gitlink in the index or in HEAD): status, a worktree
 * diff and even `add -A` start a git inside it to see whether it is dirty, and that git reads the nested repository's own config, filter
 * drivers and all, which the kernel's settings do not reach by name. A job folder never needs one.
 */
async function assertNoNestedRepos(pin: GitPin): Promise<void> {
  const paths = new Set<string>();
  const index = await git(pin, ['ls-files', '--stage', '-z'], { maxOut: 256 * 1024 * 1024 });
  if (index.code !== 0 || index.truncated) throw new GitDirError('nested', `the folder's index could not be read: ${gitText(index)}`);
  for (const e of index.stdout.toString('utf8').split('\0')) if (GITLINK.test(e)) paths.add(e.slice(e.indexOf('\t') + 1));
  if ((await git(pin, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'])).code === 0) {
    const tree = await git(pin, ['ls-tree', '-r', '-z', '--full-tree', 'HEAD'], { maxOut: 256 * 1024 * 1024 });
    if (tree.code !== 0 || tree.truncated) throw new GitDirError('nested', `the folder's HEAD could not be read: ${gitText(tree)}`);
    for (const e of tree.stdout.toString('utf8').split('\0')) if (GITLINK.test(e)) paths.add(e.slice(e.indexOf('\t') + 1));
  }
  for (const p of paths) {
    const there = await lstat(join(pin.workTree, p, '.git')).then(() => true, () => false);
    if (there) throw new GitDirError('nested', 'a git repository sits on a submodule path in the folder');
  }
}

/**
 * Pin a work folder's git directory (pin.ts): call it BEFORE a stage runs there, or for a `<repo>/.worktrees/<id>` folder (or one given
 * `repo`), at any time, since the folder must then be a linked worktree of that repository whatever its `.git` says. `expectGitDir`
 * is the git directory recorded when git made the worktree: `.git` must still lead there. Throws GitDirError: `absent` for a folder that is not a git work folder (run no git there), anything else for one that must be refused.
 */
export async function pinGitDir(workTree: string, opts: { repo?: string; expectGitDir?: string } = {}): Promise<GitPin> {
  const pin = await readPin(workTree, opts);
  await assertNoNestedRepos(pin);
  return pin;
}

/**
 * After a stage: throws GitDirError('changed') unless the folder's `.git` still says exactly what it said when `pin` was made, and
 * GitDirError('nested') if the stage left a git repository on a submodule path. The caller then refuses the stage and runs no git there.
 */
export async function checkGitPin(pin: GitPin): Promise<void> {
  await sameGitDir(pin);
  await assertNoNestedRepos(pin);
}

/** The most paths a changed-paths list holds. The same number as the worker gateway's patch limit. */
export const MAX_CHANGED_PATHS = 20_000;

/**
 * The paths a folder has changed since `base`: committed work, uncommitted edits and new files (ignored files stay out). Both sides of
 * a rename are listed. It builds the list in a scratch index, so the folder's own index is not touched, and asks for names only
 * (`--name-only`, `--no-ext-diff`, `--no-textconv`), so no diff driver or textconv of the folder's config has anything to change.
 * Past `cap` paths the list is cut and `cut` is true: a cut list can only lose a path, never gain one. Throws when git fails. The folder
 * is a GitPin: a stage has written to it.
 */
export async function changedPathsSince(dir: GitPin, base: string, opts: { cap?: number } = {}): Promise<{ paths: string[]; cut: boolean }> {
  const cap = opts.cap ?? MAX_CHANGED_PATHS;
  const scratch = await mkdtemp(join(tmpdir(), 'bulig-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    for (const args of [['read-tree', 'HEAD'], ['add', '-A']]) {
      const r = await git(dir, args, { env });
      if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${gitText(r)}`);
    }
    const diff = await git(dir, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', base], { env });
    if (diff.code !== 0 && !diff.truncated) throw new Error(`git diff failed: ${gitText(diff)}`);
    const names = diff.stdout.toString('utf8').split('\0');
    // Output is NUL-terminated, so the last piece is empty. A stopped command leaves a last piece that may be half a name: drop it.
    names.pop();
    return names.length > cap || diff.truncated ? { paths: names.slice(0, cap), cut: true } : { paths: names, cut: false };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The repository has no origin, so there is no base commit to list changes against. An ordinary state for a local-only repository, not a fault. */
export class NoOriginError extends Error {
  constructor() {
    super('the repository has no origin, so a remote worker has nothing to fetch the code from');
    this.name = 'NoOriginError';
  }
}

/**
 * The commit a job folder's branch grew from: where HEAD leaves the base branch, as a full commit id. origin's default branch comes
 * first, the same candidates the github plugin uses, so a worker and the PR agree on what "the base" is. Throws when the repository
 * has no origin or none of the candidates resolves.
 */
export async function resolveBaseCommit(cwd: string | GitPin, baseBranch?: string): Promise<string> {
  const remote = (await git(cwd, ['remote', 'get-url', 'origin'])).code === 0;
  if (!remote) throw new NoOriginError();
  const candidates = baseBranch ? [`origin/${baseBranch}`, baseBranch] : ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master'];
  for (const c of candidates) {
    if ((await git(cwd, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`])).code !== 0) continue;
    const mb = await git(cwd, ['merge-base', 'HEAD', c]);
    const sha = mb.stdout.toString('utf8').trim();
    if (mb.code === 0 && /^[0-9a-f]{40,64}$/.test(sha)) return sha;
  }
  throw new Error(`could not find the commit the job branch grew from (tried ${candidates.join(', ')})`);
}
