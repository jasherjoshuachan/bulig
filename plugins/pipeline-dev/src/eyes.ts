import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The Eyes config (ADR 0015): for each repo alias, where the repo is, how to tell its deploy of the merge commit is live, and which
 * URLs to look at once it is. Read and checked once, when the pipeline starts. URLs come only from here, never from a plan or a PR.
 */
export interface EyesCheck {
  url: string;
  expectStatus: number;
  expectText?: string;
  timeoutMs: number;
}

export type EyesDeploy =
  | { source: 'github'; environment: string; timeoutMs: number; pollMs: number }
  | { source: 'url'; url: string; timeoutMs: number; pollMs: number };

export interface EyesRepo {
  alias: string;
  /** The repo folder, with ~ expanded and made absolute. */
  path: string;
  deploy: EyesDeploy;
  checks: EyesCheck[];
  settleMs: number;
  attempts: number;
  retryDelayMs: number;
}

/** At most this many checks per repo, as the live-check plugin allows. */
export const MAX_EYES_CHECKS = 5;
/** The shortest poll: the deploy wait reads the GitHub API, and a faster loop only spends the rate limit. */
export const MIN_POLL_MS = 5_000;

const ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** A path as the pipeline compares it: ~ expanded, absolute, no trailing slash. */
export function repoPath(p: string, home = homedir()): string {
  const expanded = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
  return resolve(expanded);
}

function int(where: string, v: unknown, min: number, max: number, dflt: number): number {
  if (v === undefined) return dflt;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new Error(`pipeline-dev: ${where} must be a whole number from ${min} to ${max}, not ${JSON.stringify(v)}`);
  return v;
}

function text(where: string, v: unknown, max: number): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > max || /[\u0000-\u001f\u007f]/.test(v)) throw new Error(`pipeline-dev: ${where} must be a non-empty line of text (at most ${max} characters)`);
  return v;
}

/** An http or https URL with no user or password in it. The live-check plugin also refuses private and loopback hosts when it runs. */
export function plainUrl(where: string, v: unknown): string {
  const s = text(where, v, 2000);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new Error(`pipeline-dev: ${where} is not a URL: ${JSON.stringify(s)}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error(`pipeline-dev: ${where} must be an http or https URL`);
  if (u.username || u.password) throw new Error(`pipeline-dev: ${where} must not carry a user or password`);
  return s;
}

function only(where: string, o: Record<string, unknown>, keys: string[]): void {
  const extra = Object.keys(o).filter((k) => !keys.includes(k));
  if (extra.length) throw new Error(`pipeline-dev: ${where} has unknown keys: ${extra.join(', ')}`);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Check the `eyes` block and fill in the defaults. Throws, naming the field, on anything it cannot use. Undefined: no Eyes at all. */
export function parseEyes(raw: unknown, home = homedir()): EyesRepo[] | undefined {
  if (raw === undefined) return undefined;
  if (!isObject(raw)) throw new Error('pipeline-dev: eyes must be an object of repo aliases');
  const repos: EyesRepo[] = [];
  for (const [alias, v] of Object.entries(raw)) {
    const at = `eyes.${alias}`;
    if (!ALIAS.test(alias)) throw new Error(`pipeline-dev: ${JSON.stringify(alias)} is not a usable alias under eyes (letters, digits, dot, dash, underscore)`);
    if (!isObject(v)) throw new Error(`pipeline-dev: ${at} must be an object`);
    only(at, v, ['path', 'deploy', 'checks', 'settleMs', 'attempts', 'retryDelayMs']);
    const path = repoPath(text(`${at}.path`, v.path, 1000), home);
    if (!isObject(v.deploy)) {
      // Looking before the new commit is live checks the old site, so checks without a deploy block are refused.
      throw new Error(`pipeline-dev: ${at} needs a deploy block: without one the checks would look at the old site`);
    }
    const d = v.deploy;
    const timeoutMs = int(`${at}.deploy.timeoutMs`, d.timeoutMs, 60_000, 6 * 3_600_000, 900_000);
    const pollMs = int(`${at}.deploy.pollMs`, d.pollMs, MIN_POLL_MS, 600_000, 15_000);
    let deploy: EyesDeploy;
    if (d.source === 'github') {
      only(`${at}.deploy`, d, ['source', 'environment', 'timeoutMs', 'pollMs']);
      deploy = { source: 'github', environment: text(`${at}.deploy.environment`, d.environment, 255), timeoutMs, pollMs };
    } else if (d.source === 'url') {
      only(`${at}.deploy`, d, ['source', 'url', 'timeoutMs', 'pollMs']);
      deploy = { source: 'url', url: plainUrl(`${at}.deploy.url`, d.url), timeoutMs, pollMs };
    } else {
      throw new Error(`pipeline-dev: ${at}.deploy.source must be "github" or "url", not ${JSON.stringify(d.source)}`);
    }
    if (v.checks !== undefined && !Array.isArray(v.checks)) throw new Error(`pipeline-dev: ${at}.checks must be a list`);
    const list = (v.checks ?? []) as unknown[];
    if (list.length > MAX_EYES_CHECKS) throw new Error(`pipeline-dev: ${at}.checks has ${list.length} checks; at most ${MAX_EYES_CHECKS}`);
    const checks = list.map((c, i): EyesCheck => {
      const w = `${at}.checks[${i}]`;
      if (!isObject(c)) throw new Error(`pipeline-dev: ${w} must be an object`);
      only(w, c, ['url', 'expectStatus', 'expectText', 'timeoutMs']);
      return {
        url: plainUrl(`${w}.url`, c.url),
        expectStatus: int(`${w}.expectStatus`, c.expectStatus, 100, 599, 200),
        ...(c.expectText !== undefined && { expectText: text(`${w}.expectText`, c.expectText, 1000) }),
        timeoutMs: int(`${w}.timeoutMs`, c.timeoutMs, 1, 120_000, 10_000),
      };
    });
    const dup = repos.find((r) => r.path === path);
    if (dup) throw new Error(`pipeline-dev: eyes.${dup.alias} and ${at} name the same path`);
    repos.push({
      alias,
      path,
      deploy,
      checks,
      settleMs: int(`${at}.settleMs`, v.settleMs, 0, 3_600_000, 30_000),
      attempts: int(`${at}.attempts`, v.attempts, 1, 10, 3),
      retryDelayMs: int(`${at}.retryDelayMs`, v.retryDelayMs, 0, 600_000, 20_000),
    });
  }
  return repos;
}

/** The Eyes entry for a job's repo, matched on the folder. Undefined when the repo has none. */
export const eyesFor = (repos: EyesRepo[] | undefined, repo: string, home = homedir()): EyesRepo | undefined => {
  if (!repos?.length) return undefined;
  const want = repoPath(repo, home);
  return repos.find((r) => r.path === want);
};
