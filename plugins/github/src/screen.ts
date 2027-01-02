/**
 * THE GITHUB DOOR (ADR 0017 point 5, order of work step 5). The github plugin holds the GitHub token, so it screens what it is about to
 * put in a commit, push to the remote or write into a pull request, with `screen()` from @bulig/secret-scan:
 *  - the token it holds, a canary from its config, or the canary marker: refused, fail closed. Nothing is committed, pushed or opened,
 *    and the job gets a refusal that names kinds and places only, never the matched text;
 *  - only a shape rule (a credential-shaped string that is no held value): the work goes ahead, with a note the next card shows. Shape
 *    rules catch real non-secrets, so on this door they warn first and enforce after a clean soak (ADR 0013's path for the gates);
 *  - a screen that throws, or changes git could not read in full: a refusal, since nothing can then say the work is clean.
 *
 * What it looks at, per door. Before a commit: the message, and the file names, added lines and binary files of the work about to be
 * committed. Before a push and the PR: the branch name, the title and the body, and everything the branch holds since the base (each
 * commit by itself, its message and author included, since the commits travel with the branch). Read by git from the folder, never from
 * what a stage said.
 */
import { ChangesError, baseVersions, stageChanges, type GitPin, type StageChanges } from '@bulig/git';
import { GITHUB_DOOR_FIELDS, UNCHECKED_NOTE, noteOf, screen as defaultScreen, screenLine, withNewShapes, type ScreenNote, type ScreenOptions, type ScreenResult } from '@bulig/secret-scan';

export type ScreenFn = (value: unknown, opts?: ScreenOptions) => ScreenResult;

/** What the door found: nothing, only shape-only hits (a note the card shows), or a refusal. */
export type DoorVerdict = { action: 'send'; note?: undefined } | { action: 'flag'; note: ScreenNote } | { action: 'refuse'; note: ScreenNote; why?: string };

/** What the plugin holds that no stage may carry out: its token, and the canaries its config lists. */
export interface Held {
  known: readonly string[];
  canaries: readonly string[];
}

/** The refusal for work nothing could check. */
const unchecked = (): DoorVerdict => ({ action: 'refuse', note: { ...UNCHECKED_NOTE, kinds: [], fields: [] } });

/** `screen()` on `value`, with the door's field allowlist. A screen that throws, or answers with something else, is a refusal. */
export function screenDoor(value: Record<string, unknown>, held: Held, fn: ScreenFn = defaultScreen): DoorVerdict {
  let r: ScreenResult;
  try {
    r = fn(value, { known: [...held.known], canaries: [...held.canaries], fields: [...GITHUB_DOOR_FIELDS] });
  } catch {
    return unchecked();
  }
  const note = noteOf(r);
  if (!note) return { action: 'send' };
  return note.refused ? { action: 'refuse', note } : { action: 'flag', note };
}

/**
 * What git read from a folder, or why it could not. Too large and too many commits are fixed texts that name no path; any other git
 * failure is not repeated (its message can hold a file name), and is only a refusal.
 */
async function readChanges(dir: GitPin, start: string | undefined, bin: string | undefined, tip?: { head: string; commitsOnly?: boolean }): Promise<{ changes: StageChanges } | { why: string | undefined }> {
  try {
    return { changes: await stageChanges(dir, start, { ...(bin && { bin }), ...tip }) };
  } catch (err) {
    const size = err instanceof ChangesError && /too many to screen|too large to screen/.test(err.message) ? err.message : undefined;
    const hint = size && start === undefined ? `${size}; no base branch was found, so every commit on the branch was counted` : size;
    return { why: hint };
  }
}

const cannotLook = (why: string | undefined): DoorVerdict => ({ ...unchecked(), ...(why && { why }) });

const named = (where: 'commit' | 'push', c: StageChanges) => ({ files: c.files, added: c.added, binary: c.binary, ...(where === 'push' && { commits: c.commits, objects: c.objects ?? [] }) });

/**
 * Before a commit: the message, and the work about to be committed (everything uncommitted in the folder that git would add, ignored
 * files left out), read through a scratch index so the folder's own index is untouched.
 */
export async function screenCommit(pin: GitPin, head: string | undefined, message: string, branch: string | undefined, held: Held, opts: { bin?: string; fn?: ScreenFn } = {}): Promise<DoorVerdict> {
  const read = await readChanges(pin, head, opts.bin, head === undefined ? undefined : { head });
  if (!('changes' in read)) return cannotLook(read.why);
  const changes = read.changes;
  return screenDoor({ commit: { message, ...named('commit', changes) }, ...(branch !== undefined && { branch }) }, held, opts.fn);
}

/**
 * Before a push and the PR: the branch name, the title, the body, and every commit `reviewed` holds that `base` does not (`base`
 * undefined: every commit, all of them the job's), each by itself. Both are full commit ids; no name is read, HEAD included, so
 * nothing the stage can write decides what is screened.
 *
 * A changed file is sent whole, so it is screened whole: a held value or a canary anywhere in it refuses. A shape the base already has in
 * one of the changed files is another matter. It is on the remote, and a card that warns of it each time is a card nobody believes. So when
 * shapes were all that was found, the push is looked at once more with only those objects that hold a shape on a line the base's versions do not have.
 * The base is read from its commit id down with every object checked against its id, so a stage cannot pass a new secret off as an old one.
 * If that look cannot be made, the first answer stands.
 */
export async function screenPush(pin: GitPin, reviewed: string, base: string | undefined, branch: string, title: string, body: string, held: Held, opts: { bin?: string; fn?: ScreenFn } = {}): Promise<DoorVerdict> {
  const read = await readChanges(pin, base, opts.bin, { head: reviewed, commitsOnly: true });
  if (!('changes' in read)) return cannotLook(read.why);
  const changes = read.changes;
  const look = (c: StageChanges) => screenDoor({ branch, pr: { title, body }, push: named('push', c) }, held, opts.fn);
  const first = look(changes);
  if (first.action !== 'flag' || base === undefined || !changes.objects || !first.note.fields.includes('push.objects[]')) return first;
  const old = await baseVersions(pin, base, changes.files, opts.bin ? { bin: opts.bin } : {}).catch(() => undefined);
  return old ? look({ ...changes, objects: withNewShapes(changes.objects, old) }) : first;
}

/** The branch name, title and body alone: for a door with no folder to read (a revert, whose content is already on the base). */
export function screenPr(branch: string, title: string, body: string, held: Held, fn?: ScreenFn): DoorVerdict {
  return screenDoor({ branch, pr: { title, body } }, held, fn);
}

/** The error of a step the github door refused. It says what was found and where, never what. */
export const refusalText = (note: ScreenNote, nothing: string, why?: string): string => `refused by the github door's screen: ${screenLine(note)}${why ? ` (${why})` : ''}. ${nothing}`;
