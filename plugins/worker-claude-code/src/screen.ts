/**
 * THE WORKER'S SCREEN (ADR 0017 point 5, order of work step 4). Whoever holds a secret checks its own output for it. The worker holds
 * the run's Claude login, its passEnv values and any token of its own, so before it sends a stage's result it screens every string of
 * that result and everything the stage changed, with `screen()` from @bulig/secret-scan:
 *  - an exact held value, a canary, or the canary marker: the stage fails closed and sends only a refusal note (kinds and places);
 *  - only a shape rule: the result goes as it is, with a flag the next card shows;
 *  - a screen that throws, or changes that cannot be read: a refusal, since nothing can then say the output is clean.
 * The in-process worker and the remote client (`bulig worker`, before POST /result) both run this, on the same parts.
 *
 * What a stage changed, for the screen: every file name, the added lines of each text change, the new bytes of each binary file, and
 * the whole text of each commit the stage made (message and author), each commit's own changes included. Read by git from the folder,
 * never from the model's text. A commit is screened by itself, not only the net change, because the commits travel with the branch:
 * a line added in one commit and taken out in the next is still pushed.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readCredential } from '@bulig/credentials';
import { git, gitText, type GitPin } from '@bulig/git';
// A function only, called after load: index.ts re-exports this file, so a value read from it at load time would not be set yet.
import { secretValuesOf } from './index.ts';
import { STAGE_RESULT_FIELDS, UNCHECKED_NOTE, noteOf, screen as defaultScreen, type ScreenNote, type ScreenOptions, type ScreenResult } from '@bulig/secret-scan';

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

/** The changes could not be read in full. The caller refuses the stage. */
export class ChangesError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangesError';
  }
}

/** Where a stage starts: the commit its folder's HEAD is at, or that the folder is no git work tree (nothing there is ever committed). */
export type StageStart = { git: false } | { git: true; head: string | undefined };

const SHA = /^[0-9a-f]{40,64}$/;

/**
 * Read before the stage runs, so nothing the stage does can move it. Never throws. `pin` is the folder's GitPin, made before the stage;
 * a folder with none (not a git work folder) is `{ git: false }`.
 */
export async function stageStart(dir: GitPin | undefined): Promise<StageStart> {
  if (!dir) return { git: false };
  try {
    const inside = await git(dir, ['rev-parse', '--is-inside-work-tree']);
    if (inside.code !== 0 || inside.stdout.toString('utf8').trim() !== 'true') return { git: false };
    const head = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    const sha = head.stdout.toString('utf8').trim();
    return { git: true, head: head.code === 0 && SHA.test(sha) ? sha : undefined };
  } catch {
    return { git: false };
  }
}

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
}

async function read(dir: GitPin, args: string[], budget: Budget, env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const r = await git(dir, args, { maxOut: Math.max(0, budget.left), ...(env && { env }) });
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
export async function stageChanges(dir: GitPin, start: string | undefined): Promise<StageChanges> {
  const out: StageChanges = { files: [], added: [], binary: [], commits: [] };
  const budget: Budget = { left: MAX_CHANGE_BYTES };
  if (start !== undefined && !SHA.test(start)) throw new ChangesError('no commit to start from');
  const head = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  const hasHead = head.code === 0;
  const ids = hasHead
    ? (await read(dir, ['rev-list', '--reverse', `--max-count=${MAX_STAGE_COMMITS + 1}`, start ? `${start}..HEAD` : 'HEAD'], budget))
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
  const scratch = await mkdtemp(join(tmpdir(), 'bulig-screen-'));
  try {
    const env = { GIT_INDEX_FILE: join(scratch, 'index') };
    // With no commit at all the scratch index starts empty, and `diff --cached` with no commit compares against nothing.
    if (hasHead) await read(dir, ['read-tree', 'HEAD'], budget, env);
    await read(dir, ['add', '-A'], budget, env);
    await diffInto(dir, hasHead ? ['diff', '--cached', 'HEAD'] : ['diff', '--cached'], out, budget, env);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
  return out;
}

// ----- what the worker holds -----

/** Variables of the process the worker runs in that hold a secret the stage never gets (NEVER_PASS names that look like one). */
const HELD_NAME = /^(?:GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|GITHUB_ENTERPRISE_TOKEN|BULIG_\w*(?:TOKEN|SECRET|PASSWORD|KEY|_URL)\w*)$/;
/**
 * Every value the worker screens for: what the stage's environment carries as a secret (its Claude login and every passEnv value, as
 * `secretValuesOf` reads them), the tokens of the process the worker runs in (GH_TOKEN and BULIG_ tokens and URLs, which never reach the
 * stage), the kernel's credential files where this process can read them (see `credentialSecrets`), and `extra` (the remote client's
 * gateway token and its login from a file). Empty and missing values are left out.
 */
export function heldSecrets(childEnv: NodeJS.ProcessEnv, source: NodeJS.ProcessEnv = process.env, extra: readonly (string | undefined)[] = []): string[] {
  const out = new Set<string>(secretValuesOf(childEnv));
  for (const [name, value] of Object.entries(source)) if (value && HELD_NAME.test(name)) out.add(value);
  for (const v of credentialSecrets(source)) out.add(v);
  for (const v of extra) if (v) out.add(v);
  return [...out];
}

/** The kernel's credential files that hold one secret each (systemd LoadCredential=, @bulig/credentials). `config` is not one. */
const SECRET_CREDENTIALS = ['claude-token', 'gh-token', 'telegram-token', 'pg-url'] as const;

/**
 * The secrets in `$CREDENTIALS_DIRECTORY` of the process the worker runs in: the Claude login, the GitHub token, the Telegram bot token,
 * the database URL, and each token of `worker-tokens` (one `id=token` line per worker). The in-process worker runs inside the kernel,
 * so on a server it can read all of them; a remote client usually has none, and then this is empty. Only the default file names are
 * read: a kernel that names its files differently in its config still has those values screened when they are also set as BULIG_
 * variables, but not from the files.
 */
export function credentialSecrets(source: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const name of SECRET_CREDENTIALS) {
    const v = readCredential(name, source);
    if (v) out.push(v.trim());
  }
  const tokens = readCredential('worker-tokens', source);
  for (const line of tokens?.split(/\r?\n/) ?? []) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    const token = eq < 0 ? t : t.slice(eq + 1).trim();
    if (token) out.push(token);
  }
  return out.filter((v) => v !== '' && v !== 'none');
}

// ----- the judgment -----

export type ScreenFn = (value: unknown, opts?: ScreenOptions) => ScreenResult;

/** What to do with a stage's result: send it, send it with a flag, or send only the refusal note. */
export type ScreenVerdict = { action: 'send' } | { action: 'flag'; note: ScreenNote } | { action: 'refuse'; note: ScreenNote };

/** The refusal for output nothing could check: the shared UNCHECKED_NOTE, as a copy the caller may hold on to. */
export function uncheckedRefusal(): ScreenVerdict {
  return { action: 'refuse', note: { ...UNCHECKED_NOTE, kinds: [], fields: [] } };
}

/**
 * Screen a stage's result (`payload`, the stage.completed or stage.failed fields the worker is about to send) and its changes in one
 * `screen()` call, with the worker door's field allowlist so every hit is named by its place. A screen that throws, or answers
 * something that is not a screen result, is a refusal (UNCHECKED_NOTE).
 */
export function screenStage(payload: Record<string, unknown>, changes: StageChanges | undefined, held: { known: readonly string[]; canaries: readonly string[] }, fn: ScreenFn = defaultScreen): ScreenVerdict {
  let r: ScreenResult;
  try {
    r = fn(changes ? { ...payload, changes } : payload, { known: [...held.known], canaries: [...held.canaries], fields: [...STAGE_RESULT_FIELDS] });
  } catch {
    return uncheckedRefusal();
  }
  const note = noteOf(r);
  if (!note) return { action: 'send' };
  return note.refused ? { action: 'refuse', note } : { action: 'flag', note };
}
