import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { checkClaims, findClaims, type EvidenceRecord } from '../src/claims.ts';
import { buildRunBacks, testRunBacks } from '../src/run-lines.ts';
import { BUILD_RUNS, NOT_ON_THE_LIST, NOT_RUNS, TEST_RUNS } from './run-line-forms.ts';

const run = (target: string, ok = true): EvidenceRecord => ({ tool: 'Bash', kind: 'run', target, ok });
const passed = findClaims('VERDICT: PASS', 'test');
const built = findClaims('The build passes.', 'build');

describe('a line backs a claim only when the gate can read all of it', () => {
  it.each(TEST_RUNS)('test run: %s', (c) => {
    expect(testRunBacks(c)).toBe(true);
    expect(checkClaims(passed, [run(c)])).toEqual([]);
  });
  it.each(BUILD_RUNS)('build run: %s', (c) => {
    expect(buildRunBacks(c)).toBe(true);
    expect(checkClaims(built, [run(c)])).toEqual([]);
  });
  it.each(NOT_RUNS)('backs nothing: %s', (c) => {
    expect(testRunBacks(c)).toBe(false);
    expect(buildRunBacks(c)).toBe(false);
    expect(checkClaims(passed, [run(c)])).toHaveLength(1);
  });
  it.each(NOT_ON_THE_LIST)('a real run in a form that is not on the list: %s', (c) => {
    expect(testRunBacks(c) || buildRunBacks(c)).toBe(false);
  });

  it('takes the forms the stages of the seven-day trial used', () => {
    for (const c of ['CI=1 npx playwright test tests/not-found.spec.ts 2>&1', 'npm exec playwright test tests/not-found.spec.ts', 'CI=1 npx playwright test --reporter=list', 'CI=1 npm run test:a11y', 'npm run test:a11y -- tests/resume-modal.spec.ts', 'bash scripts/verify.sh > verify_output.log 2>&1', 'node --test test/average.test.js 2>&1']) {
      expect(testRunBacks(c), c).toBe(true);
    }
    for (const c of ['npm run -s typecheck && echo TYPECHECK_OK', 'npm run lint && npm run typecheck', 'CI=true npm run build', 'NEXT_TELEMETRY_DISABLED=1 npm run build']) expect(buildRunBacks(c), c).toBe(true);
  });
  it('a chain backs each kind of run on it, and only those', () => {
    const both = 'cd app && npm ci && npm run build && npm test && git status --short';
    expect([testRunBacks(both), buildRunBacks(both)]).toEqual([true, true]);
    expect([testRunBacks('npm run lint && echo ok'), buildRunBacks('npm test')]).toEqual([false, false]);
    expect(testRunBacks('cd app && npm ci')).toBe(false);
  });
  it('one step off the list spoils the whole line, wherever it stands', () => {
    for (const c of TEST_RUNS) {
      for (const line of [
        `true || ${c}`, `exit 0; ${c}`, `exec true && ${c}`, `set -n && ${c}`, `trap 'exit 0' EXIT && ${c}`, `X=1 && ${c}`, `node x.js && ${c}`, `${c} || true`, `${c}; true`, `${c} | tail`, `${c} |& tail`, `${c} &`,
        `${c} && exit 0`, `exec ${c}`, `! ${c}`, `(${c})`, `PATH=. ${c}`, `env ${c}`, `bash -c "${c}"`, `$(${c})`, `${c.replace(' &&', ' --passWithNoTests &&')}${c.includes(' &&') ? '' : ' --passWithNoTests'}`, `${c} > package.json`,
      ]) expect(testRunBacks(line), line).toBe(false);
    }
  });
  it('a line as long as the worker keeps may have lost its end, so it backs nothing', () => {
    const line = (n: number) => `npm test -- ${'a/'.repeat(200)}`.slice(0, n);
    expect(testRunBacks(line(298))).toBe(true);
    expect(testRunBacks(line(299))).toBe(false);
    expect(testRunBacks(line(300))).toBe(false);
  });
  it('a quoted name is not an assignment, and a quoted value is', () => {
    expect(testRunBacks('CI="1" npm test')).toBe(true);
    expect(testRunBacks('"CI=1" npm test')).toBe(false);
    expect(testRunBacks('CI=1')).toBe(false);
  });
});

describe('what the card says when no run backs the claim', () => {
  const reason = (...records: EvidenceRecord[]) => checkClaims(passed, records)[0]?.reason;
  it('tells apart no run, a failed run and a run on a line that does not count', () => {
    expect(reason()).toBe('no record of a test run this turn');
    expect(reason(run('ls'))).toBe('no record of a test run this turn');
    expect(reason(run('npm test', false))).toBe('the only test run this turn failed');
    expect(reason(run('npm test | tail'))).toContain('no record of a test run this turn that counts');
    expect(reason(run('npm test | tail', false))).toContain('no record of a test run this turn that counts');
    expect(reason(run('npm test | tail'), run('npm test', false))).toBe('the only test run this turn failed');
    expect(reason(run('npm test | tail'), run('npm test'))).toBeUndefined();
    expect(checkClaims(built, [run('npm run build | tail')])[0]!.reason).toContain('no record of a build, typecheck or lint run this turn that counts');
    expect(checkClaims(built, [run('npm test')])[0]!.reason).toBe('no record of a build, typecheck or lint run this turn');
  });
  it('reads a 1 MB command in good time', () => {
    for (const unit of ['-', '"', "'", ' && ', 'npm ', 'node ', ' test', '=', '2>&1 ']) {
      const t0 = performance.now();
      checkClaims(passed, [run(`npm test ${unit.repeat(Math.ceil((1024 * 1024) / unit.length))}`)]);
      expect(performance.now() - t0, unit).toBeLessThan(2_000);
    }
  });
});

/**
 * The claim the whole list rests on, asked of real shells: with every runner made to fail, no line the gate takes may exit 0.
 * The lines are the ones above and random ones built from the pieces that made earlier readers wrong.
 */
describe('in a real shell, a line the gate takes fails when the runner fails', () => {
  let dir = '';
  const PROGRAMS = ['npm', 'npx', 'pnpm', 'yarn', 'bun', 'node', 'vitest', 'jest', 'playwright', 'tsc', 'eslint', 'pytest', 'python', 'python3', 'go', 'cargo'];
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'bulig-run-lines-'));
    for (const d of ['bin', 'work/scripts', 'work/x', 'work/app']) mkdirSync(join(dir, d), { recursive: true });
    const stub = (path: string) => {
      // An install works; everything else fails and leaves a mark.
      writeFileSync(path, `#!/bin/sh\ncase "$1" in ci|install|i) exit 0;; esac\necho ran >> "$RAN"\nexit 1\n`);
      chmodSync(path, 0o755);
    };
    for (const p of PROGRAMS) stub(join(dir, 'bin', p));
    stub(join(dir, 'work/scripts/verify.sh'));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const inShell = (shell: string, line: string): { code: number | null; ran: boolean } => {
    const ran = join(dir, 'ran');
    rmSync(ran, { force: true });
    const r = spawnSync(shell, ['-c', line], { cwd: join(dir, 'work'), env: { PATH: `${join(dir, 'bin')}:/usr/bin:/bin`, RAN: ran, HOME: dir }, stdio: 'ignore', timeout: 20_000 });
    return { code: r.status, ran: existsSync(ran) && readFileSync(ran, 'utf8') !== '' };
  };
  const holds = (line: string) => {
    for (const shell of ['/bin/bash', '/bin/sh']) {
      const { code, ran } = inShell(shell, line);
      expect(code, `${shell}: ${line}`).not.toBe(0);
      expect(ran || line.includes('cd '), `${shell}: ${line}`).toBe(true);
    }
  };

  it('the lines on the list', { timeout: 120_000 }, () => {
    for (const c of [...TEST_RUNS, ...BUILD_RUNS]) holds(c);
  });
  it('random lines', { timeout: 120_000 }, () => {
    const pieces = ['npm test', 'npx vitest run', 'npm run build', 'npm ci', 'cd x', 'echo ok', 'true', 'CI=1 ', 'X=1 ', ' ', ' ', '&&', '&&', '&&', ' && ', '||', ';', '|', '&', '2>&1', '> a.log', '>a.log', ' >> b.txt', '"', "'", '\\', '#', '!', '(', ')', '-', '--', 'exit 0', 'exec ', 'set -n', '$', '`'];
    let seed = 20261226;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    let taken = 0;
    for (let i = 0; i < 60_000 && taken < 150; i++) {
      const line = Array.from({ length: 2 + next(6) }, () => pieces[next(pieces.length)]!).join('');
      if (!testRunBacks(line) && !buildRunBacks(line)) continue;
      taken++;
      holds(line);
    }
    expect(taken).toBeGreaterThan(50);
  });
});
