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
  /**
   * Only on a push read (`commitsOnly`): everything else the push sends, read as the objects themselves. Every blob whole, every tag
   * whole, and every name in every tree (a folder with nothing in it, a submodule entry, any mode). The commits are in `commits`.
   */
  objects?: Buffer[];
  /**
   * Only on a push read: the part of `objects` that no text diff shows in full, which is all but the blobs in `added`. With `near` it holds
   * everything the push adds, without the lines of a changed file that the base already has.
   */
  unshown?: Buffer[];
}

/** The most commits one stage may make and still be screened. More cannot all be read, so the stage is refused. */
export const MAX_STAGE_COMMITS = 100;
/** The most bytes of git output read for one stage's changes. A stage that changed more is refused: it cannot be shown clean. */
export const MAX_CHANGE_BYTES = 64 * 1024 * 1024;

/** The most objects (commits, trees, blobs, tags) one push may hold and still be screened. */
export const MAX_PUSH_OBJECTS = 20_000;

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
 * The added lines of a patch, one buffer per file, with the context lines around them when `context` is set. Hunks are read by their counts, so a content line that looks like a header
 * (an added `+++ x` or `diff --git`) is still read as content.
 */
export function addedLines(patch: Buffer, context = false): Buffer[] {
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
        if (context) current.push(line.subarray(1));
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

/** The entry names of a raw tree object: `<mode> <name>\0<id bytes>` repeated. `idBytes` is 20 (sha1) or 32 (sha256). */
function treeNames(raw: Buffer, idBytes: number): Buffer[] {
  const names: Buffer[] = [];
  let at = 0;
  while (at < raw.length) {
    const space = raw.indexOf(0x20, at);
    const nul = space === -1 ? -1 : raw.indexOf(0, space + 1);
    if (space === -1 || nul === -1 || nul + 1 + idBytes > raw.length) throw new ChangesError('a tree in the push is not readable');
    names.push(raw.subarray(space + 1, nul));
    at = nul + 1 + idBytes;
  }
  return names;
}

/**
 * Every object a push of `head` sends that `base` does not hold (`git rev-list --objects <head> --not <base>`, ids only), read as the
 * objects themselves with `cat-file --batch`: the commits whole, the tags whole, the blobs whole, and every entry name of every tree.
 * This is what the door screens, so a folder with nothing in it or a submodule entry, which no diff lists, is read too.
 */
async function pushObjects(dir: GitPin, head: string, base: string | undefined, budget: Budget, out: StageChanges, shown: ReadonlySet<string>): Promise<void> {
  const listed = (await read(dir, ['rev-list', '--objects', '--no-object-names', head, ...(base ? ['--not', base] : [])], budget)).toString('utf8').split('\n').filter(Boolean);
  if (listed.length > MAX_PUSH_OBJECTS) throw new ChangesError(`the push holds more than ${MAX_PUSH_OBJECTS} objects, too many to screen`);
  const ids = listed.map((l) => l.trim().split(' ')[0]!);
  for (const id of ids) if (!SHA.test(id)) throw new ChangesError('git listed something that is not an object id');
  if (!ids.length) return;
  const r = await git(dir, ['--no-replace-objects', 'cat-file', '--batch'], { input: Buffer.from(`${ids.join('\n')}\n`), maxOut: Math.max(0, budget.left), ...(budget.bin && { bin: budget.bin }) });
  if (r.truncated) throw new ChangesError(`the push is larger than ${MAX_CHANGE_BYTES / 1024 / 1024} MiB, too large to screen`);
  if (r.code !== 0) throw new ChangesError(`git cat-file failed: ${gitText(r)}`);
  budget.left -= r.stdout.length;
  const buf = r.stdout;
  const idBytes = ids[0]!.length / 2;
  const objects: Buffer[] = [];
  const unshown: Buffer[] = [];
  let at = 0;
  for (const id of ids) {
    const nl = buf.indexOf(10, at);
    const header = nl === -1 ? [] : buf.subarray(at, nl).toString('latin1').split(' ');
    if (header[0] !== id || header.length !== 3) throw new ChangesError('an object in the push is missing or not readable');
    const size = Number(header[2]);
    const body = buf.subarray(nl + 1, nl + 1 + size);
    if (!Number.isInteger(size) || body.length !== size) throw new ChangesError('an object in the push is not readable');
    at = nl + 1 + size + 1;
    // A tree whole too: the id of a submodule entry is 20 bytes the stage chooses, and names alone would not show them.
    const read = header[1] === 'tree' ? [body, ...treeNames(body, idBytes)] : header[1] === 'blob' || header[1] === 'tag' ? [body] : [];
    if (!read.length && header[1] !== 'commit') throw new ChangesError('an object in the push is of a kind that cannot be read');
    objects.push(...read);
    if (header[1] !== 'blob' || !shown.has(id)) unshown.push(...read);
  }
  out.objects = objects;
  out.unshown = unshown;
}

const DIFF_FLAGS = ['--no-renames', '--no-textconv', '--no-color', '--ignore-submodules=none'];
const ZERO = /^0+$/;
const GITLINK = '160000';

/**
 * What one diff wrote into `into`: `cmd` is `diff` (with `--cached HEAD` on a scratch index) or `diff-tree` (one commit against each of
 * its parents, or against nothing for a root commit). The ids of the blobs it read as text are added to `shown`.
 */
async function diffInto(dir: GitPin, cmd: string[], into: StageChanges, budget: Budget, env?: NodeJS.ProcessEnv, shown?: Set<string>): Promise<void> {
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
    blobOf.delete(s.slice(4)); // not shown as text
    if (!blob || ZERO.test(blob.id) || blob.mode === GITLINK || !SHA.test(blob.id)) continue; // deleted, or a submodule: no new bytes
    into.binary.push(await read(dir, ['cat-file', 'blob', blob.id], budget, env));
  }
  into.added.push(...addedLines(await read(dir, [verb!, ...tree, '-p', '-U0', ...DIFF_FLAGS, ...rest], budget, env)));
  if (shown) for (const { id } of blobOf.values()) shown.add(id);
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
  const shown = new Set<string>();
  for (const id of ids) {
    if (!SHA.test(id)) throw new ChangesError('git listed something that is not a commit');
    out.commits.push(await read(dir, ['cat-file', 'commit', id], budget));
    await diffInto(dir, ['diff-tree', id], out, budget, undefined, shown);
  }
  if (opts.commitsOnly) {
    await pushObjects(dir, tip, start, budget, out, shown);
    return out;
  }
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

/** Lines of context around each change in `nearLines`: enough for a name on an old line and its value on the new line below it. */
const NEAR = 3;

/**
 * The lines every commit from `start` (not included) to `head` adds, each with the NEAR lines around it: one buffer per file per diff. Both
 * are full commit ids. Each commit is compared with its own parents, so a line the base does not hold is added by one of them and is here.
 * Throws ChangesError as stageChanges does.
 */
export async function nearLines(dir: GitPin, start: string, head: string, opts: { bin?: string } = {}): Promise<Buffer[]> {
  if (!SHA.test(start) || !SHA.test(head)) throw new ChangesError('no commit to read');
  const budget: Budget = { left: MAX_CHANGE_BYTES, ...(opts.bin && { bin: opts.bin }) };
  const ids = (await read(dir, ['rev-list', '--reverse', `--max-count=${MAX_STAGE_COMMITS + 1}`, `${start}..${head}`], budget)).toString('utf8').split('\n').filter(Boolean);
  if (ids.length > MAX_STAGE_COMMITS) throw new ChangesError(`the push holds more than ${MAX_STAGE_COMMITS} commits, too many to read`);
  const out: Buffer[] = [];
  for (const id of ids) {
    if (!SHA.test(id)) throw new ChangesError('git listed something that is not a commit');
    out.push(...addedLines(await read(dir, ['diff-tree', '-r', '-m', '--root', '--no-commit-id', '-p', `-U${NEAR}`, ...DIFF_FLAGS, id], budget), true));
  }
  return out;
}
