import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

// WHERE A WORK FOLDER'S GIT DIRECTORY IS, FIXED BEFORE A STAGE RUNS (the review of #157, finding 1).
//
// A git worktree's `.git` is a one-line file inside the worktree: `gitdir: <path>`. A stage can write to its worktree, so it could
// point that file at a git directory of its own whose config names a clean filter, a textconv, an fsmonitor or a hook. Every git
// command the kernel or a worker runs in that folder afterwards (the changed-files list, the screen, the patch, the commit, the push)
// would then run that program outside the stage's sandbox, with whatever the kernel holds in its environment.
//
// So the git directory is read once, before the stage (or derived from the repository the job folder hangs off), and every later
// call names it explicitly with --git-dir and --work-tree: a rewritten `.git` is never consulted. After the stage, `.git` must still
// say exactly what it said before; if it does not, the stage is refused and no git command runs in that folder at all.

/** A work folder and its git directories, as real paths, read before a stage could change them. */
export interface GitPin {
  /** The work folder. */
  readonly workTree: string;
  /** Its own git directory: `<common>/worktrees/<name>` for a linked worktree, the `.git` folder itself for a plain repository. */
  readonly gitDir: string;
  /** Where the config, the objects and the hooks live. The same as gitDir for a plain repository. */
  readonly commonDir: string;
  /**
   * True when the git directory or the common directory is inside the work folder, which a stage can write to: a plain repository's
   * `.git` folder. Then the repository's own config is not trusted either (see pinnedConfig), and no call with credentials is made.
   */
  readonly inside: boolean;
  /** What `.git` was when the pin was made: a file and its exact text, or a folder and its real path. */
  readonly dotGit: { readonly kind: 'file'; readonly text: string } | { readonly kind: 'dir'; readonly real: string };
}

/**
 * `absent`: the folder has no `.git` (it is not a git work folder). `changed`: `.git` is not what it was, or does not point where it
 * must. `nested`: a git repository sits on a submodule path, whose own config git would read. `config`: the folder's git config sets
 * something the kernel cannot override on the command line.
 */
export type GitDirProblem = 'absent' | 'changed' | 'nested' | 'config';

/** The folder's git directory cannot be trusted, so no git command may run there. */
export class GitDirError extends Error {
  readonly problem: GitDirProblem;
  constructor(problem: GitDirProblem, message: string) {
    super(message);
    this.name = 'GitDirError';
    this.problem = problem;
  }
}

/** `p` is `root` or somewhere under it. Both are real paths. */
export const isWithin = (p: string, root: string): boolean => {
  const r = relative(root, p);
  return r === '' || (r.split(sep)[0] !== '..' && !isAbsolute(r));
};

/** The repository a job folder hangs off when the folder is `<repo>/.worktrees/<id>` (the github plugin's layout), else undefined. */
export function layoutRepo(workTree: string): string | undefined {
  const abs = resolve(workTree);
  return basename(dirname(abs)) === '.worktrees' ? dirname(dirname(abs)) : undefined;
}

const MAX_POINTER_BYTES = 4096;

/** A small regular file's text. A symlink, a folder or a big file is refused: git's pointer files are one short line. */
async function smallFile(path: string): Promise<string | undefined> {
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
  if (!st.isFile() || st.size > MAX_POINTER_BYTES) throw new GitDirError('changed', `${basename(path)} in the git directory is not a small plain file`);
  return readFile(path, 'utf8');
}

const real = async (p: string, what: string): Promise<string> => {
  try {
    return await realpath(p);
  } catch {
    throw new GitDirError('changed', `${what} does not exist`);
  }
};

/** One pointer line (`gitdir: x`, or a bare path in `commondir` and `gitdir`), without its line break. Anything more is refused. */
function oneLine(text: string, what: string): string {
  const line = text.replace(/\r?\n$/, '');
  if (!line || /[\r\n\0]/.test(line)) throw new GitDirError('changed', `${what} is not one line`);
  return line;
}

/** Read a work folder's `.git` and follow it, the way git does, without running git. `wt` is a real path. */
export async function readGitDir(wt: string): Promise<Omit<GitPin, 'workTree' | 'inside'>> {
  const dot = join(wt, '.git');
  let st;
  try {
    st = await lstat(dot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new GitDirError('absent', 'the folder has no .git');
    throw err;
  }
  if (st.isSymbolicLink()) throw new GitDirError('changed', '.git is a symlink');
  if (st.isDirectory()) {
    const gitDir = await real(dot, '.git');
    const common = await smallFile(join(gitDir, 'commondir'));
    const commonDir = common === undefined ? gitDir : await real(resolve(gitDir, oneLine(common, 'commondir')), 'the common git directory');
    return { gitDir, commonDir, dotGit: { kind: 'dir', real: gitDir } };
  }
  if (!st.isFile()) throw new GitDirError('changed', '.git is neither a file nor a folder');
  const text = await smallFile(dot);
  const m = /^gitdir: ?(.+)$/.exec(oneLine(text ?? '', '.git'));
  if (!m) throw new GitDirError('changed', '.git does not say where the git directory is');
  const gitDir = await real(resolve(wt, m[1]!), 'the git directory .git names');
  const common = await smallFile(join(gitDir, 'commondir'));
  if (common === undefined) return { gitDir, commonDir: gitDir, dotGit: { kind: 'file', text: text! } }; // a --separate-git-dir repository
  const commonDir = await real(resolve(gitDir, oneLine(common, 'commondir')), 'the common git directory');
  // A linked worktree's git directory names the worktree back. One that names another folder is not this folder's.
  const back = await smallFile(join(gitDir, 'gitdir'));
  if (back === undefined) throw new GitDirError('changed', 'the git directory does not name its worktree');
  const owner = await real(dirname(resolve(gitDir, oneLine(back, 'gitdir'))), 'the worktree the git directory names');
  if (owner !== wt) throw new GitDirError('changed', 'the git directory belongs to another folder');
  return { gitDir, commonDir, dotGit: { kind: 'file', text: text! } };
}

/**
 * Pin a work folder's git directory without running git. With `repo` (default: the repository of a `<repo>/.worktrees/<id>` folder),
 * the folder must be one of that repository's linked worktrees: its `.git` must point into the repository's own `worktrees/` folder,
 * whatever a stage wrote, and exactly one entry there may name the folder back (a stage that made a second one could otherwise pass
 * its own git directory off as the real one). With `expectGitDir` (the git directory recorded when git made the worktree), `.git` must
 * lead there and nowhere else. Without either, `.git` is trusted as it is now: call it before the stage runs.
 */
export async function readPin(workTree: string, opts: { repo?: string; expectGitDir?: string } = {}): Promise<GitPin> {
  let wt: string;
  try {
    wt = await realpath(workTree);
  } catch {
    throw new GitDirError('absent', 'the folder is not there');
  }
  const found = await readGitDir(wt);
  if (opts.expectGitDir !== undefined) {
    const expected = await realpath(opts.expectGitDir).catch(() => resolve(opts.expectGitDir!));
    if (found.gitDir !== expected) throw new GitDirError('changed', ".git does not point at the git directory recorded when the worktree was made");
  }
  const repo = opts.repo ?? layoutRepo(workTree);
  if (repo !== undefined) {
    let trusted: string;
    try {
      trusted = (await readGitDir(await realpath(repo))).commonDir;
    } catch (err) {
      throw new GitDirError('changed', `the repository's own git directory could not be read: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (found.commonDir !== trusted || dirname(found.gitDir) !== join(trusted, 'worktrees')) {
      throw new GitDirError('changed', ".git does not point into the job's repository");
    }
    if ((await worktreeEntriesNaming(join(trusted, 'worktrees'), wt)) !== 1) {
      throw new GitDirError('changed', "more than one of the repository's worktree entries names the folder, so the one git made cannot be told");
    }
  }
  return { workTree: wt, ...found, inside: isWithin(found.gitDir, wt) || isWithin(found.commonDir, wt) };
}

/** How many entries in a repository's `worktrees/` folder name `wt` (a real path) as their worktree. An unreadable entry names nothing. */
async function worktreeEntriesNaming(worktrees: string, wt: string): Promise<number> {
  let count = 0;
  for (const name of await readdir(worktrees).catch(() => [] as string[])) {
    const entry = join(worktrees, name);
    try {
      const back = await smallFile(join(entry, 'gitdir'));
      if (back === undefined) continue;
      if ((await realpath(dirname(resolve(entry, oneLine(back, 'gitdir'))))) === wt) count++;
    } catch {
      // not a worktree entry that names a folder that exists
    }
  }
  return count;
}

/** Throws GitDirError('changed') unless `.git` still says what it said when `pin` was made, and still leads to the same directories. */
export async function sameGitDir(pin: GitPin): Promise<void> {
  const now = await readGitDir(pin.workTree).catch((err: unknown) => {
    throw err instanceof GitDirError ? new GitDirError('changed', `.git was changed: ${err.message}`) : err;
  });
  const same =
    now.gitDir === pin.gitDir &&
    now.commonDir === pin.commonDir &&
    now.dotGit.kind === pin.dotGit.kind &&
    (now.dotGit.kind === 'file' ? pin.dotGit.kind === 'file' && now.dotGit.text === pin.dotGit.text : pin.dotGit.kind === 'dir' && now.dotGit.real === pin.dotGit.real);
  if (!same) throw new GitDirError('changed', '.git was changed');
}
