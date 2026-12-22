import { createHash } from 'node:crypto';
import { findSecrets } from '@bulig/secret-scan';

/**
 * The monitor's config (ADR 0016, point 7), checked once at load. Anything it does not know is refused, so a typo such as
 * `everyMins` fails the start instead of quietly running with the default.
 */

/** An HTTP check: one GET with no model, every `everyMin` minutes. */
export interface HttpCheck {
  type: 'http';
  name: string;
  url: string;
  expectStatus: number;
  expectText?: string;
  everyMin: number;
  timeoutMs: number;
}

/** A job `running` with no `job.status` or `stage.*` event for `afterMin` minutes. */
export interface IdleCheck {
  type: 'idle';
  name: string;
  afterMin: number;
  everyMin: number;
}

/** `failures` or more `stage.failed` events in the last `windowMin` minutes. */
export interface ErrorCheck {
  type: 'error';
  name: string;
  failures: number;
  windowMin: number;
  everyMin: number;
}

export type Check = HttpCheck | IdleCheck | ErrorCheck;

/** Most checks one monitor runs. */
export const MAX_CHECKS = 20;
/** Default minutes between two runs of an HTTP check (the spec's "every 15 minutes"). */
export const HTTP_EVERY_MIN = 15;
/** Default minutes between two runs of an idle or error check. They read memory only, so they are cheap. */
export const WATCH_EVERY_MIN = 1;
/** Default time one HTTP request may take, in ms. */
export const HTTP_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 30_000;
const MAX_EXPECT_TEXT = 200;
const MAX_URL = 2_000;
const DAY_MIN = 24 * 60;
const WEEK_MIN = 7 * DAY_MIN;
const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/;

const FIELDS: Record<Check['type'], readonly string[]> = {
  http: ['type', 'name', 'url', 'expectStatus', 'expectText', 'everyMin', 'timeoutMs'],
  idle: ['type', 'name', 'afterMin', 'everyMin'],
  error: ['type', 'name', 'failures', 'windowMin', 'everyMin'],
};

const fail = (what: string): Error => new Error(`monitor: ${what}`);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A whole number from `min` to `max`, or `dflt` when the field is absent. Throws otherwise. */
function int(where: string, field: string, v: unknown, min: number, max: number, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw fail(`${where}: ${field} must be a whole number from ${min} to ${max}`);
  return v;
}

/**
 * Why this URL is refused, or undefined when it may be fetched. Only `http` and `https`, no user or password, and nothing
 * credential-shaped in it (a key in the query string), because a config can end up in a log. The text of a refused URL is
 * never repeated in the error.
 */
export function refuseUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw === '') return 'no URL given';
  if (raw.length > MAX_URL) return `the URL is longer than ${MAX_URL} characters`;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return 'the URL does not parse';
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return 'only http and https URLs are checked';
  if (u.username || u.password) return 'a URL with a user or password in it is not checked';
  const kinds = findSecrets(raw);
  if (kinds.length) return `the URL looks like it holds a credential (${kinds.join(', ')})`;
  return undefined;
}

function checkName(where: string, v: unknown, seen: Set<string>): string {
  if (typeof v !== 'string' || !NAME.test(v)) throw fail(`${where}: name must be 1 to 48 lower-case letters, digits, "-" or "_", starting with a letter or digit`);
  const kinds = findSecrets(v);
  if (kinds.length) throw fail(`${where}: name looks like a credential (${kinds.join(', ')})`);
  if (seen.has(v)) throw fail(`${where}: name "${v}" is used by another check`);
  seen.add(v);
  return v;
}

function parseCheck(raw: unknown, i: number, seen: Set<string>): Check {
  const where = `checks[${i}]`;
  if (!isObject(raw)) throw fail(`${where} must be an object`);
  const type = raw.type ?? 'http';
  if (type !== 'http' && type !== 'idle' && type !== 'error') throw fail(`${where}: type must be "http", "idle" or "error"`);
  const unknown = Object.keys(raw).filter((k) => !FIELDS[type].includes(k));
  if (unknown.length) throw fail(`${where}: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')} for a ${type} check`);
  const name = checkName(where, raw.name, seen);
  const at = `check "${name}"`;
  if (type === 'idle') {
    return { type, name, afterMin: int(at, 'afterMin', raw.afterMin, 1, WEEK_MIN, 30), everyMin: int(at, 'everyMin', raw.everyMin, 1, DAY_MIN, WATCH_EVERY_MIN) };
  }
  if (type === 'error') {
    return {
      type,
      name,
      failures: int(at, 'failures', raw.failures, 1, 1000, 3),
      windowMin: int(at, 'windowMin', raw.windowMin, 1, WEEK_MIN, 60),
      everyMin: int(at, 'everyMin', raw.everyMin, 1, DAY_MIN, WATCH_EVERY_MIN),
    };
  }
  const bad = refuseUrl(raw.url);
  if (bad) throw fail(`${at}: ${bad}`);
  if (raw.expectText !== undefined && (typeof raw.expectText !== 'string' || raw.expectText === '' || raw.expectText.length > MAX_EXPECT_TEXT)) {
    throw fail(`${at}: expectText must be text of 1 to ${MAX_EXPECT_TEXT} characters`);
  }
  return {
    type,
    name,
    url: raw.url as string,
    expectStatus: int(at, 'expectStatus', raw.expectStatus, 100, 599, 200),
    ...(raw.expectText !== undefined && { expectText: raw.expectText as string }),
    everyMin: int(at, 'everyMin', raw.everyMin, 1, DAY_MIN, HTTP_EVERY_MIN),
    timeoutMs: int(at, 'timeoutMs', raw.timeoutMs, 1000, MAX_TIMEOUT_MS, HTTP_TIMEOUT_MS),
  };
}

/** The checks in a monitor config, with defaults filled in. Throws an error that names the plugin for anything wrong. */
export function parseConfig(cfg: unknown): Check[] {
  if (!isObject(cfg)) throw fail('config must be an object');
  const extra = Object.keys(cfg).filter((k) => k !== 'checks' && k !== 'reflections');
  if (extra.length) throw fail(`unknown config field${extra.length > 1 ? 's' : ''} ${extra.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  const list = cfg.checks;
  if (!Array.isArray(list) || list.length === 0) throw fail('checks must list at least one check');
  if (list.length > MAX_CHECKS) throw fail(`checks lists ${list.length} checks; at most ${MAX_CHECKS}`);
  const seen = new Set<string>();
  return list.map((c, i) => parseCheck(c, i, seen));
}

/** Which daily reflections run (ADR 0016, point 8). Both are on unless the config turns one off. */
export interface Reflections {
  /** List jobs `running` or `awaiting_approval` with no event for 24 hours. */
  staleJobs: boolean;
  /** Report three failed jobs in a row for one repo whose task titles share at least half their words. */
  failureLoops: boolean;
}

const REFLECTION_FIELDS = ['staleJobs', 'failureLoops'] as const;

/** The `reflections` part of a monitor config, with defaults filled in. Throws an error that names the plugin for anything wrong. */
export function parseReflections(cfg: unknown): Reflections {
  const raw = isObject(cfg) ? cfg.reflections : undefined;
  if (raw === undefined) return { staleJobs: true, failureLoops: true };
  if (!isObject(raw)) throw fail('reflections must be an object');
  const unknown = Object.keys(raw).filter((k) => !(REFLECTION_FIELDS as readonly string[]).includes(k));
  if (unknown.length) throw fail(`reflections: unknown field${unknown.length > 1 ? 's' : ''} ${unknown.map((k) => JSON.stringify(k.slice(0, 40))).join(', ')}`);
  for (const f of REFLECTION_FIELDS) if (raw[f] !== undefined && typeof raw[f] !== 'boolean') throw fail(`reflections: ${f} must be true or false`);
  return { staleJobs: raw.staleJobs !== false, failureLoops: raw.failureLoops !== false };
}

/**
 * A short hash of what a check judges, so a state stored by a check that has since changed is not compared with. How often it
 * runs (`everyMin`) is left out: a new interval does not make an old state wrong. A hash, so the URL is not copied into state.
 */
export function fingerprint(c: Check): string {
  const { everyMin: _every, ...what } = c;
  return createHash('sha256').update(JSON.stringify(what)).digest('base64url').slice(0, 16);
}
