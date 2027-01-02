/**
 * Lessons at job end (ADR 0016 point 3). Each lesson is a fixed template sentence filled from structured fields on the record:
 * stage names, statuses, attempts, counts. Text a model wrote (a review, a plan, a gate's warning lines, a command's output) is
 * never read into a sentence. The one model-chosen value kept, a command's text, goes into `data`, at most MAX_DATA characters.
 * The reviewer's words (reviewNote) are no lesson: they are only offered, and a person's tap is what saves them.
 *
 * The command is screened whole, before any cut (review of #137: a token crossing the cut was kept as a fragment the screen no longer
 * flagged). A hit refuses the lesson; a clean command that must be cut loses its last partial word (cutWhole).
 */
import { createHash } from 'node:crypto';
import type { Stage } from '@bulig/plugin-sdk';
import { SECRET_KINDS, findSecrets, type SecretKind } from '@bulig/secret-scan';
import { clipText, parsePlain, parseVerdict } from '@bulig/text';
import { formsThatWorked, givesCredential } from './forms.ts';
import { MAX_DATA, WORKER_TARGET_CAP, cutWhole, flatten, type MemoryType } from './records.ts';

export interface Lesson {
  type: MemoryType;
  text: string;
  data?: { command: string };
  /** Set when a field behind the lesson held a credential: the kinds found. The lesson must be refused whole, never stored. */
  refused?: SecretKind[];
}

/** One check command seen in a job: the stage where it first failed, and the stage where the same command later passed. */
export interface RunNote {
  /** A hash of the whole command as read, so two commands that share their first characters are never taken for one. */
  key: string;
  /** The command, cut to MAX_DATA with no partial word (cutWhole). Empty when it held or named a credential, or nothing whole was left. */
  command: string;
  failedIn: string;
  passedIn?: string;
  /** Credential kinds found in the whole command. Its lesson is refused. */
  kinds?: SecretKind[];
}

/** Most characters of a command read and screened: the gateway's cap on a remote worker's target. Anything past it is never kept. */
export const MAX_COMMAND_READ = 1000;

/** What the plugin keeps about a running job until it ends, in its own state. */
export interface JobTrack {
  runs: RunNote[];
  /** Forms of a command that worked after another form of it failed in the same run of a stage (forms.ts). */
  forms?: FormNote[];
}

/** A form that worked, whole and already screened, and the stage it was in. */
export interface FormNote {
  command: string;
  stage: string;
}

/** Most check commands tracked per job, and most evidence records read from one stage event (the worker's own cap). */
export const MAX_TRACKED_RUNS = 50;
export const MAX_RECORDS_READ = 300;
/** Most lessons of each kind written for one job, and most in all. */
export const MAX_CHECK_LESSONS = 3;
export const MAX_LESSONS = 10;

/**
 * A command that runs a check: tests, lint, type checks, a build or a verify script. Matched on whole words in the command, which
 * the worker already cut to 300 characters; one alternation with no nesting, so it cannot backtrack.
 */
const CHECK = /\b(?:test|tests|vitest|jest|pytest|mocha|playwright|lint|eslint|ruff|mypy|tsc|typecheck|verify|check|build)\b/i;
export const isCheckCommand = (command: string): boolean => CHECK.test(clipText(command, 300));

const STAGE = /^[a-z][a-z0-9-]{0,30}$/;
/** A stage name fit for a sentence, or undefined. Stage names come from the pipeline, but they arrive in a payload, so they are checked. */
const stageName = (v: unknown): string | undefined => (typeof v === 'string' && STAGE.test(v) ? v : undefined);

/**
 * Note the check commands in one stage's evidence. A command that fails is remembered with its stage; the same command passing
 * later (in that stage or a later one) marks it recovered. Only `run` records with a boolean `ok` and a string target count.
 * Returns the same track, changed.
 */
export function noteRuns(track: JobTrack, stage: unknown, evidence: unknown): JobTrack {
  const name = stageName(stage);
  if (!name || !Array.isArray(evidence)) return track;
  for (const r of evidence.slice(0, MAX_RECORDS_READ) as Array<Record<string, unknown> | null>) {
    if (typeof r !== 'object' || r === null || r.kind !== 'run' || typeof r.target !== 'string' || typeof r.ok !== 'boolean') continue;
    const raw = clipText(r.target, MAX_COMMAND_READ);
    const full = flatten(raw);
    if (!full || !isCheckCommand(full)) continue;
    const key = createHash('sha256').update(full).digest('hex').slice(0, 16);
    const seen = track.runs.find((n) => n.key === key);
    if (!r.ok && !seen && track.runs.length < MAX_TRACKED_RUNS) {
      // Screened as read and as flattened, before any cut. A hit keeps no text at all, only the kinds.
      const kinds = [...new Set([...findSecrets(raw), ...findSecrets(full)])];
      // It may have arrived cut: at the worker's cap, or past what is read here. Then its end is not known to be a whole word.
      const arrivedCut = r.target.length >= WORKER_TARGET_CAP;
      const command = kinds.length || givesCredential(full) ? '' : cutWhole(full, MAX_DATA, arrivedCut);
      track.runs.push({ key, command, failedIn: name, ...(kinds.length && { kinds }) });
    } else if (r.ok && seen && seen.passedIn === undefined) seen.passedIn = name;
  }
  return track;
}

/** Note the forms in one stage's evidence that worked after another form failed. The same form twice in a stage is one note. Returns the same track, changed. */
export function noteForms(track: JobTrack, stage: unknown, evidence: unknown): JobTrack {
  const name = stageName(stage);
  if (!name || !Array.isArray(evidence)) return track;
  for (const command of formsThatWorked(evidence.slice(0, MAX_RECORDS_READ))) {
    const forms = track.forms ?? [];
    if (forms.length >= MAX_TRACKED_RUNS || forms.some((f) => f.command === command && f.stage === name)) continue;
    track.forms = [...forms, { command, stage: name }];
  }
  return track;
}

/** A track read back from state, checked. Anything else starts empty. One saved before forms were noted has none. */
export function parseTrack(v: unknown): JobTrack {
  const { runs, forms } = (v ?? {}) as { runs?: unknown; forms?: unknown };
  if (!Array.isArray(runs)) return { runs: [] };
  const good = (Array.isArray(forms) ? forms : []).slice(0, MAX_TRACKED_RUNS).filter(
    (f): f is FormNote => typeof f === 'object' && f !== null && typeof f.command === 'string' && f.command !== '' && f.command.length <= MAX_DATA && stageName(f.stage) !== undefined,
  );
  const ok = runs.slice(0, MAX_TRACKED_RUNS).filter(
    (n): n is RunNote =>
      typeof n === 'object' && n !== null && typeof n.key === 'string' && /^[0-9a-f]{16}$/.test(n.key) && typeof n.command === 'string' &&
      n.command.length <= MAX_DATA && stageName(n.failedIn) !== undefined && (n.passedIn === undefined || stageName(n.passedIn) !== undefined) &&
      (n.kinds === undefined || (Array.isArray(n.kinds) && n.kinds.length > 0 && n.kinds.every((k: unknown) => (SECRET_KINDS as readonly unknown[]).includes(k)))),
  );
  return { runs: ok, ...(good.length && { forms: good }) };
}

const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);
const list = (xs: number[]): string => (xs.length <= 1 ? String(xs[0] ?? '') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);
const outputOf = (s: Stage): Record<string, unknown> => (typeof s.output === 'object' && s.output !== null && !Array.isArray(s.output) ? (s.output as Record<string, unknown>) : {});
const nonEmptyList = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** Stages that review the work and send it back to build on a fail. */
const REVIEWERS = ['test', 'review'];

/**
 * Whether the approve-plan question asked after these stages was for more files (ADR 0026), not for the plan itself: both use the
 * same stage name. It was when a test stage that named extra files came last before it. A stage cut off by a restart is skipped, as
 * the pipeline does. The file names are a model's, so only their presence is read.
 */
function askedForFiles(before: readonly Stage[]): boolean {
  const asker = before.filter((s) => !outputOf(s).interrupted).findLast((s) => s.name === 'plan' || s.name === 'approve-plan' || s.name === 'test');
  const extra = asker?.name === 'test' ? outputOf(asker).extraScope : undefined;
  return Array.isArray(extra) && extra.some((x) => typeof x === 'string' && x !== '');
}

/**
 * The lessons one finished job proves, from its stages (oldest first, as the job API returns them) and its tracked runs. Six
 * kinds, as ADR 0016 point 3 lists them; each sentence is a template over names and counts.
 */
export function lessonsFor(stages: readonly Stage[], track: JobTrack): Lesson[] {
  const out: Lesson[] = [];

  // 1. A check command that failed and later passed (fact). The command is data, not part of the sentence.
  for (const n of track.runs.filter((r) => r.passedIn !== undefined).slice(0, MAX_CHECK_LESSONS)) {
    const text = n.failedIn === n.passedIn
      ? `A check command failed and later passed in the ${n.failedIn} stage of the same job.`
      : `A check command failed in the ${n.failedIn} stage and later passed in the ${n.passedIn} stage of the same job.`;
    if (n.kinds) out.push({ type: 'fact', text, refused: n.kinds });
    else out.push({ type: 'fact', text, ...(n.command && { data: { command: n.command } }) });
  }

  // 1b. A command that worked in another form than the one that failed (fact). Any command, not only a check. The form is data too.
  for (const f of (track.forms ?? []).slice(0, MAX_CHECK_LESSONS)) {
    out.push({ type: 'fact', text: `A command failed in the ${f.stage} stage, and this form of it then worked.`, data: { command: f.command } });
  }

  // 2. A review stage that sent the job back to build, by stage and attempt (fact). The reviewer's words are not read.
  for (const name of REVIEWERS) {
    const attempts = stages
      .map((s, i) => ({ s, i }))
      .filter(({ s, i }) => s.name === name && s.status === 'failed' && stages.slice(i + 1).some((later) => later.name === 'build'))
      .map(({ s }) => s.attempt)
      .filter((a) => Number.isInteger(a) && a > 0);
    if (attempts.length) {
      out.push({ type: 'fact', text: `The ${name} stage sent the job back to build ${times(attempts.length)} (${name} attempt${attempts.length > 1 ? 's' : ''} ${list(attempts)}).` });
    }
  }

  // 3. A person's deny of a named stage (correction). approval.denied carries no reason, so the lesson says only what was refused.
  const denied = new Set(
    stages.flatMap((s, i) => {
      if (!/^approve-[a-z]{1,20}$/.test(s.name) || s.status !== 'failed' || typeof outputOf(s).deniedBy !== 'string') return [];
      return [s.name === 'approve-plan' && askedForFiles(stages.slice(0, i)) ? 'A person refused more files for an approved plan.' : `A person denied the ${s.name} stage.`];
    }),
  );
  for (const text of denied) out.push({ type: 'correction', text });

  // 4. A revert offered by Eyes (fact): an approve-revert stage was opened. Names the Eyes stage that failed before it, if any.
  const offer = stages.findIndex((s) => s.name === 'approve-revert');
  if (offer >= 0) {
    const broke = stages.slice(0, offer).reverse().find((s) => (s.name === 'live' || s.name === 'deploy') && s.status === 'failed');
    out.push({ type: 'fact', text: broke ? `Eyes offered a revert after the ${broke.name} stage failed.` : 'Eyes offered a revert after the change was merged.' });
  }

  // 5. A gate warning that repeated (fact): the gate, the stage and the count. The warning lines quote the model, so they are not read.
  const warned = new Map<string, number>();
  for (const s of stages) {
    const name = stageName(s.name);
    if (!name) continue;
    const o = outputOf(s);
    if (nonEmptyList(o.unverified)) warned.set(`gate-evidence|${name}`, (warned.get(`gate-evidence|${name}`) ?? 0) + 1);
    if (nonEmptyList(o.promises)) warned.set(`gate-promise|${name}`, (warned.get(`gate-promise|${name}`) ?? 0) + 1);
  }
  for (const [key, n] of warned) {
    if (n < 2) continue;
    const [gate, name] = key.split('|');
    out.push({ type: 'fact', text: `${gate} warned on the ${name} stage ${times(n)} in one job.` });
  }

  return out.slice(0, MAX_LESSONS);
}

/** How a note with the reviewer's words starts, so they read as the AI's wherever the note goes. */
export const REVIEW_LABEL = 'The AI reviewer sent the work back: ';

/**
 * What the reviewer said when it last sent the work back, as the text of a note: the plain line (ADR 0029) of the last review that
 * said FAIL and wrote one. Undefined when none did. A review with no usable verdict counts as failed in the pipeline, but it sent nothing
 * back: its line may say that all is well. It is model text, so it is only offered: nothing here or in lessonsFor stores it.
 */
export function reviewNote(stages: readonly Stage[]): string | undefined {
  const said = stages
    .filter((s) => s.name === 'review' && s.status === 'failed')
    .map((s) => outputOf(s).result)
    .map((result) => (typeof result === 'string' && parseVerdict(result) === 'FAIL' ? parsePlain(result) : undefined));
  const last = said.findLast((x) => x !== undefined);
  return last && flatten(`${REVIEW_LABEL}${last}`);
}
