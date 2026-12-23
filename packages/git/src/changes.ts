/**
 * What a folder's git history and work changed, as a screen needs to read it (ADR 0017 point 5): every file name, the added lines of
 * each text change, the new bytes of each binary file and the whole text of each commit, each commit's own changes included. Read by
 * git from the folder, never from a model's text. Two doors use it: the worker's screen (everything a stage changed) and the github
 * plugin's door (what is about to be committed, and what is about to be pushed).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, gitText } from './index.ts';
import type { GitPin } from './pin.ts';


export interface StageChanges {
  /** Every path a commit of the stage or its uncommitted work touched, as git wrote it. */
  files: Buffer[];
  /** The added lines of each text change, one buffer per file per diff, lines joined by a line break. */
  added: Buffer[];
  /** The new bytes of each binary file a diff wrote. */
  binary: Buffer[];
  /** The whole text of each commit the stage made (`git cat-file commit`): tree, parents, author, committer and message. */
  commits: Buffer[];
}

/** The most commits one stage may make and still be screened. More cannot all be read, so the stage is refused. */
export const MAX_STAGE_COMMITS = 100;
/** The most bytes of git output read for one stage's changes. A stage that changed more is refused: it cannot be shown clean. */
export const MAX_CHANGE_BYTES = 64 * 1024 * 1024;

/** The changes could not be read in full. The caller refuses. */
export class ChangesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangesError';
  }
}

const SHA = /^[0-9a-f]{40,64}$/;

/** Splits git's NUL-separated output into its pieces, the empty last one dropped. */
const nulSplit = (b: Buffer): Buffer[] => {
  const out: Buffer[] = [];
  let at = 0;
  for (let i = b.indexOf(0); i !== -1; i = b.indexOf(0, at)) {
    out.push(b.subarray(at, i));
    at = i + 1;
  }
  if (at < b.length) out.push(b.subarray(at));
  return out;
};

const HUNK = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/;

/**
 * The added lines of a `-U0` patch, one buffer per file. Hunks are read by their counts, so a content line that looks like a header
 * (an added `+++ x` or `diff --git`) is still read as content.
 */
export function addedLines(patch: Buffer): Buffer[] {
  const files: Buffer[] = [];
  let current: Buffer[] = [];
  const flush = () => {
    if (current.length) files.push(Buffer.concat(current.flatMap((l, i) => (i ? [Buffer.from('\n'), l] : [l]))));
    current = [];
  };
  let minus = 0;
  let plus = 0;
  let at = 0;
  while (at <= patch.length) {
    let nl = patch.indexOf(10, at);
    if (nl === -1) nl = patch.length;
    const line = patch.subarray(at, nl);
    at = nl + 1;
    if (minus > 0 || plus > 0) {
      const c = line[0];
      if (c === 0x2b /* + */ && plus > 0) {
        current.push(line.subarray(1));
        plus--;
        continue;
      }
      if (c === 0x2d /* - */ && minus > 0) {
        minus--;
        continue;
      }
      if (c === 0x5c /* \ No newline at end of file */) continue;
      if (c === 0x20 /* context, not in -U0 */) {
        minus = Math.max(0, minus - 1);
        plus = Math.max(0, plus - 1);
        continue;
      }
      minus = plus = 0; // a line that cannot be in a hunk: read it as a header below
    }
    const head = line.subarray(0, 120).toString('latin1');
    if (head.startsWith('diff --git ') || head.startsWith('diff --cc ') || head.startsWith('diff --combined ')) flush();
    const m = head.startsWith('@@ ') ? HUNK.exec(head) : null;
    if (m) {
      minus = m[1] === undefined ? 1 : Number(m[1]);
      plus = m[2] === undefined ? 1 : Number(m[2]);
    }
  }
  flush();
  return files;
}

interface Budget {
  left: number;
  /** The git program, when it is not `git`. */
  bin?: string;
}

async function read(dir: GitPin, args: string[], budget: Budget, env?: NodeJS.ProcessEnv): Promise<Buffer> {
  // refs/replace/ is a name the stage can write, and with it a commit reads as another one. What is screened is the object itself.
  const r = await git(dir, ['--no-replace-objects', ...args], { maxOut: Math.max(0, budget.left), ...(env && { env }), ...(budget.bin && { bin: budget.bin }) });
  if (r.truncated) throw new ChangesError(`the changes are larger than ${MAX_CHANGE_BYTES / 1024 / 1024} MiB, too large to screen`);
  if (r.code !== 0) throw new ChangesError(`git ${args[0]} failed: ${gitText(r)}`);
  budget.left -= r.stdout.length;
  return r.stdout;
}

const DIFF_FLAGS = ['--no-renames', '--no-textconv', '--no-color', '--ignore-submodules=none'];
const ZERO = /^0+$/;
const GITLINK = '160000';

/**
 * What one diff wrote into `into`: `cmd` is `diff` (with `--cached HEAD` on a scratch index) or `diff-tree` (one commit against each of
 * its parents, or against nothing for a root commit).
 */
async function diffInto(dir: GitPin, cmd: string[], into: StageChanges, budget: Budget, env?: NodeJS.ProcessEnv): Promise<void> {
  const [verb, ...rest] = cmd;
  const tree = verb === 'diff-tree' ? ['-r', '-m', '--root', '--no-commit-id'] : [];
  // Names and blob ids: ":<old mode> <new mode> <old id> <new id> <status>\0<path>\0" per entry.
  const raw = nulSplit(await read(dir, [verb!, ...tree, '--raw', '-z', '--no-abbrev', ...DIFF_FLAGS, ...rest], budget, env));
  const blobOf = new Map<string, { id: string; mode: string }>();
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const meta = raw[i]!.toString('latin1').replace(/^:/, '').split(' ');
    const path = raw[i + 1]!;
    into.files.push(path);
    blobOf.set(path.toString('latin1'), { id: meta[3] ?? '', mode: meta[1] ?? '' });
  }
  // Which of them git treats as binary: "-\t-\t<path>\0" in numstat.
  for (const entry of nulSplit(await read(dir, [verb!, ...tree, '--numstat', '-z', ...DIFF_FLAGS, ...rest], budget, env))) {
    const s = entry.toString('latin1');
    if (!s.startsWith('-\t-\t')) continue;
    const blob = blobOf.get(s.slice(4));
    if (!blob || ZERO.test(blob.id) || blob.mode === GITLINK || !SHA.test(blob.id)) continue; // deleted, or a submodule: no new bytes
    into.binary.push(await read(dir, ['cat-file', 'blob', blob.id], budget, env));
  }
  into.added.push(...addedLines(await read(dir, [verb!, ...tree, '-p', '-U0', ...DIFF_FLAGS, ...rest], budget, env)));
}

/**
 * Everything the stage changed since `start` (stageStart's head): each commit it made, by itself, and its uncommitted work, as the
 * github plugin would commit it (ignored files stay out). With no `start` (a folder with no commit yet) every commit and every file is
 * the stage's. Reads the folder through a scratch index, so the folder's own is untouched. Throws ChangesError when any of it cannot
 * be read (too many commits, too many bytes, a git error): the caller then refuses. `dir` is the folder's GitPin, made before the stage
 * and checked after it (checkGitPin), so a `.git` the stage rewrote is never read.
 */
export async function stageChanges(dir: GitPin, start: string | undefined, opts: { bin?: string; head?: string; commitsOnly?: boolean } = {}): Promise<StageChanges> {
  const out: StageChanges = { files: [], added: [], binary: [], commits: [] };
  const budget: Budget = { left: MAX_CHANGE_BYTES, ...(opts.bin && { bin: opts.bin }) };
  if (start !== undefined && !SHA.test(start)) throw new ChangesError('no commit to start from');
  // `opts.head` is a full commit id the caller already holds (the reviewed commit): then no name, HEAD included, is read at all.
  if (opts.head !== undefined && !SHA.test(opts.head)) throw new ChangesError('no commit to read');
  const tip = opts.head ?? 'HEAD';
  if (opts.commitsOnly && opts.head === undefined) throw new ChangesError('a commits-only read needs the commit');
  const head = await git(dir, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', `${tip}^{commit}`], opts.bin ? { bin: opts.bin } : {});
  const hasHead = head.code === 0;
  if (opts.commitsOnly) {
    // A shallow file is one more thing a stage can write: it ends the history where it says, and so hides what is before it.
    const shallow = await read(dir, ['rev-parse', '--is-shallow-repository'], budget);
    if (shallow.toString('utf8').trim() !== 'false') throw new ChangesError('the repository is shallow, so its history cannot be read in full');
    if (!hasHead) throw new ChangesError('the commit is not in the repository');
  }
  const ids = hasHead
    ? (await read(dir, ['rev-list', '--reverse', `--max-count=${MAX_STAGE_COMMITS + 1}`, start ? `${start}..${tip}` : tip], budget))
        .toString('utf8')
        .split('\n')
        .filter(Boolean)
    : [];
  if (ids.length > MAX_STAGE_COMMITS) throw new ChangesError(`the stage made more than ${MAX_STAGE_COMMITS} commits, too many to screen`);
  for (const id of ids) {
    if (!SHA.test(id)) throw new ChangesError('git listed something that is not a commit');
    out.commits.push(await read(dir, ['cat-file', 'commit', id], budget));
    await diffInto(dir, ['diff-tree', id], out, budget);
  }
  if (opts.commitsOnly) return out;
  const scratch = await mkdtemp(join(tmpdir(), 'bulig-screen-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    // With no commit at all the scratch index starts empty, and `diff --cached` with no commit compares against nothing.
    if (hasHead) await read(dir, ['read-tree', tip], budget, env);
    await read(dir, ['add', '-A'], budget, env);
    await diffInto(dir, hasHead ? ['diff', '--cached', tip] : ['diff', '--cached'], out, budget, env);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return out;
}
