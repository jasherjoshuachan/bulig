import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { diffPathsOf, parseClaudeOutput, repoFactsOf } from '../../worker-claude-code/src/index.ts';
import {
  checkClaims,
  clean,
  evidenceLines,
  evidenceLog,
  evidenceSummary,
  findClaims,
  buildRunBacks,
  isBuildCommand,
  isTestCommand,
  testRunBacks,
  packageOf,
  parseChangedPaths,
  parseRecords,
  parseRepoFacts,
  recordLine,
  type Claim,
  type EvidenceRecord,
  type RepoFacts,
} from '../src/claims.ts';

const run = (target: string, ok = true): EvidenceRecord => ({ tool: 'Bash', kind: 'run', target, ok });
const read = (target: string, ok = true): EvidenceRecord => ({ tool: 'Read', kind: 'read', target, ok });
const edit = (target: string, ok = true): EvidenceRecord => ({ tool: 'Edit', kind: 'edit', target, ok });
// Every header a record printed, as if the kernel had listed it as changed. For tests about what the command text allows.
const checkExact = checkClaims;
const printed = (records: readonly EvidenceRecord[]) => records.flatMap((r) => r.diffPaths ?? []);
const kinds = (text: string, stage = 'build') => findClaims(text, stage).map((c) => c.kind);

describe('findClaims', () => {
  it('finds test, build, file and change claims', () => {
    expect(kinds('All tests pass.')).toEqual(['test']);
    expect(kinds('The test suite is green.')).toEqual(['test']);
    expect(kinds('42 tests passed')).toEqual(['test']);
    expect(kinds('The typecheck passes and lint is clean.')).toEqual(['build']);
    expect(kinds('It compiles without errors.')).toEqual(['build']);
    expect(kinds('There are no type errors.')).toEqual(['build']);
    expect(kinds('I fixed the off-by-one in the parser.')).toEqual(['changed']);
    expect(kinds('The bug has been fixed.')).toEqual(['changed']);
    expect(kinds('`src/a.ts` exports multiply.')).toEqual(['file']);
    expect(kinds('I read src/a.ts and README.md.')).toEqual(['file']);
  });

  it('a file claim names its paths', () => {
    const [c] = findClaims('`./src/a.ts` defines the router, and packages/core/src/bus.ts exports Bus.', 'plan');
    expect(c!.paths).toEqual(['src/a.ts', 'packages/core/src/bus.ts']);
  });

  it('VERDICT: PASS is a test claim on the test stage and a looked-at-it claim on review', () => {
    expect(kinds('Done.\nVERDICT: PASS', 'test')).toEqual(['test']);
    expect(kinds('Fine.\nVERDICT: PASS', 'review')).toEqual(['looked']);
    expect(kinds('Fine.\nVERDICT: PASS', 'build')).toEqual([]);
    expect(kinds('Broken.\nVERDICT: FAIL', 'test')).toEqual([]);
  });

  it('skips plans, conditions and wishes', () => {
    for (const t of [
      'The tests should pass when this is done.',
      'Make sure all tests pass.',
      'We will add a test and the suite will be green.',
      'If the typecheck passes, merge.',
      'Verify that the tests pass.',
      'Add `src/multiply.js` that exports multiply.',
      'Create a new file `src/new.ts` which exports helper.',
    ]) {
      expect(kinds(t), t).toEqual([]);
    }
  });

  it('skips a pass claim that is really a failure report', () => {
    expect(kinds('The tests do not pass.')).toEqual([]);
    expect(kinds('Tests passed before, now they fail.')).toEqual([]);
    expect(kinds('The build is not clean.')).toEqual([]);
  });

  it('does not take a statement that nothing was changed for a claim of a change', () => {
    for (const t of [
      'The change is docs-only, so I added no tests.',
      'I added no tests.',
      'I have added no new files.',
      "I've changed nothing in src.",
      'I did not add any tests.',
      "I didn't add a test for it.",
      'I have not edited any files.',
      "I haven't edited anything.",
      'No files were edited.',
      'No files have been changed.',
      'Nothing has been changed.',
      'Nothing was changed.',
      'This was done without editing any file.',
      'Nothing has been updated, and no file has been removed.',
      'I made no edits, so I fixed nothing.',
    ]) {
      expect(kinds(t), t).toEqual([]);
    }
  });

  it('still takes a plain claim of a change, with a negation that is about something else', () => {
    for (const t of ['I edited README.md.', 'I added a test.', 'I modified the parser.', "We've updated the docs.", 'The parser has now been fixed.', 'I fixed the no-results bug.', 'I added tests, not docs.']) {
      expect(kinds(t), t).toEqual(['changed']);
    }
  });

  it('a negation in one clause does not hide a claim in another clause of the same sentence', () => {
    for (const t of [
      'I added no tests but edited README.md.',
      'I added no tests, and updated README.md.',
      'I changed nothing in src; I fixed the docs.',
      'Nothing has been removed, but I added a test.',
      'I added no tests, then fixed the typo.',
    ]) {
      expect(kinds(t), t).toEqual(['changed']);
    }
  });

  it('a negator earlier in the sentence does not hide a later claim of a change', () => {
    for (const t of [
      'There were no failures after I fixed it.',
      'Not a single test failed after I fixed the parser.',
      'No one complained after I updated the config.',
      'Since nothing else was needed I updated README.md.',
      'Nothing else was needed when I edited README.md.',
      'No errors appeared before I added the check.',
      'There was no delay because I fixed the bug.',
      'No one asked, and the parser has now been fixed.',
      'Since nothing else was needed the bug has been fixed.',
    ]) {
      expect(kinds(t), t).toEqual(['changed']);
    }
  });

  describe('a skip or failure word in its other sense does not hide the claim', () => {
    it('"failed" and "without" in a clean report: zero failures is a pass claim', () => {
      for (const [t, k] of [
        ['Tests: 12 passed, 0 failed.', 'test'],
        ['All tests passed, none failed.', 'test'],
        ['All tests pass and no tests failed.', 'test'],
        ['Not a single test failed, and the suite is green.', 'test'],
        ['The build passes without warnings.', 'build'],
        ['Typecheck passes without any errors.', 'build'],
        ['The suite passes without a single failure.', 'test'],
        ['Lint is clean without new issues.', 'build'],
      ] as const) {
        expect(kinds(t), t).toEqual([k]);
      }
    });

    it('but a failure that is real still skips the sentence', () => {
      for (const t of [
        '12 passed, 3 failed.',
        '0 passed 12 failed.',
        'The tests failed.',
        'All 12 passed, 0 failed in unit, 2 failed in e2e.',
        'The tests pass without running the migration.',
        'The build did not pass without errors.',
        'Tests pass, but 1 failed earlier.',
      ]) {
        expect(kinds(t), t).toEqual([]);
      }
    });

    it('"can" as a report ("I can confirm") is a claim; "can" as an offer or instruction is not', () => {
      expect(kinds('I can confirm all tests pass.')).toEqual(['test']);
      expect(kinds('We can see that the suite is green.')).toEqual(['test']);
      for (const t of ['You can run the tests; they pass.', 'The tests can pass if the cache is warm.', 'I can add a test for it.', "Tests can't pass yet."]) {
        expect(kinds(t), t).toEqual([]);
      }
    });

    it('"once" before a past-tense change ("once I fixed it") is a report; "once" as a condition is not', () => {
      expect(kinds('Once I fixed the import, all tests passed.')).toEqual(['test', 'changed']);
      expect(kinds('I fixed the parser once I edited the lexer.')).toEqual(['changed']);
      for (const t of ['The tests pass once the cache is warm.', 'Tests pass once that is done.', 'Once I fix the import the tests pass.', 'Once I have fixed the import the tests pass.']) {
        expect(kinds(t), t).toEqual([]);
      }
    });
  });

  describe('how far back "has been changed" looks for the word that says nothing was', () => {
    // The window is four words, not five: the words just before "has been ...", the nearest four.
    it('a negator up to four words before reads as "nothing was changed"', () => {
      expect(kinds('Nothing has been updated.')).toEqual([]);
      expect(kinds('Nothing one two three has been updated.')).toEqual([]);
    });
    it('a negator five words before does not, which is the trade-off: "No one noticed it has been updated." reads clean', () => {
      expect(kinds('Nothing one two three four has been updated.')).toEqual(['changed']);
      expect(kinds('No one noticed it has been updated.')).toEqual([]);
    });
  });

  it('stays fast on 1 MB of text built to keep a negation scan busy', () => {
    const MB = 1024 * 1024;
    for (const unit of [
      'no I added ', 'I added no ', 'nothing has been changed ', 'I added no tests, ', 'I added no tests but edited ', 'I did not ',
      'tests pass not a single ', 'tests pass without any ', 'tests pass no tests ', 'I can ', 'once I ',
    ]) {
      const t0 = performance.now();
      findClaims(unit.repeat(Math.ceil(MB / unit.length)), 'test');
      // A wide budget, like the specifier scan's below: each 1 MB scan takes 17-61 ms (measured 18 Dec 2026), and a scan that goes
      // quadratic would take minutes. 3000 ms could fail on a loaded machine without saying anything about the code.
      expect(performance.now() - t0, unit).toBeLessThan(20_000);
    }
  });

  it('ignores code fences, URLs and plain prose', () => {
    expect(kinds('Here is the test:\n```ts\nexpect(run()).toBe("tests pass");\n// I fixed it\n```\nThat is all.')).toEqual([]);
    expect(kinds('See https://example.test/index.html contains docs.')).toEqual([]);
    expect(kinds('The function takes two numbers and returns their product.')).toEqual([]);
    expect(kinds('')).toEqual([]);
  });
});

describe('what counts as a test or build command', () => {
  it('knows real runners and package scripts', () => {
    for (const c of ['pnpm test', 'pnpm -r test', 'pnpm --filter @bulig/cli test', 'npm run test', 'npx vitest run', 'cd x && pnpm vitest run a.test.ts', 'FOO=1 pytest -q', 'python -m pytest', 'bash scripts/verify.sh', 'node --test', 'npm run test:a11y', 'pnpm test:unit', 'yarn test:e2e:ci', 'npx playwright test tests/a11y.spec.ts', 'pnpm exec playwright test', 'npm exec playwright test --reporter=list', 'yarn playwright test', 'playwright test']) {
      expect(isTestCommand(c), c).toBe(true);
    }
  });
  it('does not take a command that only mentions a runner', () => {
    for (const c of ['echo pnpm test', 'cat test.md', 'grep -r "vitest" .', 'ls tests', 'pnpm add test-utils', 'git log --grep test', 'echo "pnpm test"; ls', 'npm run testing', 'npm run test-utils', 'npx playwright install chromium', 'npx playwright --version', 'pnpm exec playwright install', 'npm run typecheck', 'echo npm run test:a11y', 'npx playwright test --list', 'pnpm exec playwright test --list', 'yarn playwright test --help', 'playwright test -h', 'npx playwright test-server', 'playwright test-results', 'npx playwright test.foo']) {
      expect(isTestCommand(c), c).toBe(false);
    }
  });
  it('does not take a runner told to print something instead of running', () => {
    // What npm, pnpm, node, vitest, tsc, eslint, playwright and unittest do here was checked by running them (24 Dec 2026). The rest is from their docs.
    for (const c of [
      // npm reads its own flags anywhere before a bare `--`, short ones run together too.
      'npm test --version', 'npm test --versions', 'npm test --help', 'npm test --usage', 'npm test -v', 'npm test -h', 'npm test -H', 'npm test "-?"', 'npm test -sv', 'npm test -help', 'npm test --hel', 'npm run test -v', 'npm run test:db -h localhost', 'npm test --silent -v', 'npm --silent help test', 'npm help test', 'npm -v test', 'pnpm -v test', 'pnpm --silent -h test', 'pnpm help test',
      // Quotes and redirects do not hide a flag.
      'npm test "--version"', "npm test '--version'", 'npm test --ver"sion"', 'npm test \\--version', "npm test $'--version'", 'npm test --version>/dev/null', 'npm test --version&>/dev/null', 'npx vitest list>/tmp/x', 'npm test --version</dev/null',
      // What goes to the package's own script.
      'npm test -- --help', 'npm test -- --version', 'npm test -- --list', 'npm test -- --dry-run', 'npm test -- -h', 'pnpm test --help', 'pnpm test --list', 'yarn test --version', 'pnpm test -h --silent',
      'vitest --version', 'vitest -v', 'vitest -vh', 'vitest --root . -v', 'npx vitest list', 'pnpm exec vitest list', 'vitest --root . list', 'vitest --run list', 'vitest --coverage list', 'vitest --clearCache', 'npx vitest run --help', 'npm exec -- vitest list', 'npm --prefix . exec -- vitest -v', 'npm exec playwright test --list',
      'jest --listTests', 'npx jest --version', 'npx jest -v', 'pnpm exec jest -v', 'jest --showConfig', 'mocha -V', 'mocha --dry-run',
      'pytest --collect-only', 'pytest --collectonly', 'pytest --co -q', 'pytest --fixtures', 'pytest --setup-plan', 'python -m pytest --version', 'python3 -m unittest -h',
      'go test -list .', 'go test -n ./...', 'go test -c', 'cargo test --no-run', 'cargo test -- --list', 'node --test --help', 'node --test -v', 'node --test --v8-options', 'npx playwright test "--list"', 'npx playwright test -h a.spec.ts',
      // A command handed to a shell is read as one.
      'pnpm exec sh -ce "npx playwright test --list a.spec.ts"', 'pnpm exec bash -cl "npx playwright test --list a.spec.ts"', 'pnpm exec sh -c -- "npx playwright test --list a.spec.ts"',
      'pnpm exec sh -c -e "npx playwright test --list a.spec.ts"', 'pnpm exec echo "npx playwright test --list a"',
      'pnpm exec sh -c "npx playwright test --list a.spec.ts"', 'npm exec -c "playwright test --list a.spec.ts"', 'npm exec --call "playwright test --list a.spec.ts"', 'npm exec --call="playwright test --list a.spec.ts"', 'pnpm exec bash -lc "echo hi; npx playwright test --list | head"',
      `pnpm exec sh -c "sh -c 'npx playwright test --list a.spec.ts'"`, 'pnpm exec sh -c "npx playwright test --list; npx tsc"', 'node --test --test-reporter spec -v', 'node --test -v test/a.mjs', 'node --test 2>&1 -v', 'npx vitest 2>&1 list', 'npx vitest > out.txt list',
    ]) {
      expect(isTestCommand(c), c).toBe(false);
      expect(testRunBacks(c), c).toBe(false);
    }
    // A listing next to a real run inside one quoted string: not taken as proof, because what ran is not known.
    expect(testRunBacks('npm exec -c "playwright test --list a && playwright test a"')).toBe(false);
    for (const c of [
      'npm run build -v', 'pnpm build --help', 'npm run build -- --dry-run', 'tsc --version', 'npx tsc -v', 'tsc -p . -v', 'tsc -help', 'tsc --showConfig', 'tsc -showconfig', 'tsc --init', 'tsc --all', 'tsc -p . --listFilesOnly',
      'tsc -b --dry', 'tsc -b -d', 'tsc --build --dry', 'tsc -b --clean', 'eslint --print-config a.js', 'eslint a.js -v', 'eslint --env-info', 'cargo build --help', 'go build -n ./...',
    ]) {
      expect(isBuildCommand(c), c).toBe(false);
      expect(buildRunBacks(c), c).toBe(false);
    }
  });
  it('takes a real run whose flags only look like those', () => {
    for (const c of [
      // npm takes a flag it does not know as a setting of its own and runs the script.
      'npm test --dry-run', 'npm test --list', 'npm test --co', 'npm test --no-run', 'npm test --init', 'npm test -verbose', 'npm test --version=false',
      'npm test -- -v', 'npm run test:db -- -h localhost', 'pnpm test -v', 'pnpm test:db -h localhost', 'yarn test -v', 'pytest -v', 'go test -v ./...', 'cargo test -v', 'python3 -m unittest -v',
      'npm test -- --reporter=list', 'npx playwright test --reporter list', 'npx vitest run list.test.ts', 'npx vitest run list', 'npx vitest -t list', 'npx vitest run -v', 'npx jest --verbose', 'npm test --version; npm test',
      'pnpm exec sh -c "npx playwright test a.spec.ts"', 'pnpm exec sh -c "npm test && ls -h"', `pnpm exec sh -c "npx vitest run -t 'prints --help'"`,
      'node --test test/a.mjs -v', 'node --test test/a.mjs --version', 'node --test test/a.mjs -h', 'node --test --test-reporter spec test/a.mjs -v', 'npm test # prints --help', 'npx vitest --run a list',
      'npx vitest run -t "prints --version and exits"', "npx jest -t 'the --help text'",
    ]) {
      expect(isTestCommand(c), c).toBe(true);
      expect(testRunBacks(c), c).toBe(true);
    }
    for (const c of ['npm run build --dry-run', 'tsc -p . --listFiles', 'tsc -b -v', 'tsc -b --verbose', 'tsc -d -p .', 'pnpm build -v', 'npm run build -- --clean', 'npm run lint -- --all', 'eslint . --fix-dry-run']) expect(isBuildCommand(c), c).toBe(true);
  });
  it('reads a 1 MB command built to keep the flag scan busy in good time', () => {
    for (const unit of ['-', '"', "'", '\\"', '"a', "'a", '--version', ' -v', 'vitest --root ', ' list', '$"', '\\', ' -vvvv']) {
      for (const head of ['npm test ', 'npx vitest ', 'npm test "']) {
        const t0 = performance.now();
        isTestCommand(head + unit.repeat(Math.ceil(1024 * 1024 / unit.length)));
        expect(performance.now() - t0, head + unit).toBeLessThan(20_000);
      }
    }
  });
  it('knows builds, typechecks and lints', () => {
    for (const c of ['pnpm build', 'pnpm typecheck', 'npm run lint', 'npx tsc --noEmit', 'tsc -p .', 'eslint .', 'bash scripts/verify.sh']) expect(isBuildCommand(c), c).toBe(true);
    for (const c of ['echo tsc', 'pnpm test', 'ls']) expect(isBuildCommand(c), c).toBe(false);
  });
});

describe('checkClaims', () => {
  const claims = (t: string, stage = 'build') => findClaims(t, stage);

  it('a test claim needs a test run that worked', () => {
    expect(checkClaims(claims('Tests pass.'), [run('pnpm test')])).toEqual([]);
    expect(checkClaims(claims('Tests pass.'), [])[0]!.reason).toBe('no record of a test run this turn');
    expect(checkClaims(claims('Tests pass.'), [run('pnpm test', false)])[0]!.reason).toBe('the only test run this turn failed');
    expect(checkClaims(claims('Tests pass.'), [run('echo pnpm test'), read('a.ts')])).toHaveLength(1);
  });

  // Soak jobs on jasher-portfolio, 19 Dec 2026: its tests are Playwright specs run as `npm run test:<name>` or `npx playwright test`.
  it('a Playwright run or a test:<name> script backs VERDICT: PASS on a test stage', () => {
    const verdict = claims('Ran the spec.\nVERDICT: PASS', 'test');
    expect(checkClaims(verdict, [run('npx playwright test tests/robots.spec.ts')])).toEqual([]);
    expect(checkClaims(verdict, [run('npm run test:robots')])).toEqual([]);
    expect(checkClaims(verdict, [run('set -o pipefail; npm run test:a11y 2>&1 | tail -20')])).toEqual([]);
    expect(checkClaims(verdict, [run('npx playwright test', false)])[0]!.reason).toBe('the only test run this turn failed');
    expect(checkClaims(verdict, [run('npx playwright test 2>&1 | tail -20')])).toHaveLength(1); // tail's status, not the runner's
    expect(checkClaims(verdict, [run('npx playwright install chromium'), run('npm run typecheck')])[0]!.reason).toBe('no record of a test run this turn');
    // PR #110 review: listing the specs runs none of them.
    expect(checkClaims(verdict, [run('npx playwright test --list')])).toHaveLength(1);
    expect(checkClaims(verdict, [run('npx playwright test tests/a.spec.ts --reporter=list')])).toEqual([]);
  });

  it('a build claim needs a build, typecheck or lint run that worked', () => {
    expect(checkClaims(claims('Typecheck passes.'), [run('pnpm typecheck')])).toEqual([]);
    expect(checkClaims(claims('Typecheck passes.'), [run('pnpm test')])[0]!.reason).toMatch(/no record of a build/);
  });

  it('a stage that says it edited nothing is not flagged, and one that says it edited something is', () => {
    const t = 'The change is docs-only, so I added no tests.';
    expect(checkClaims(claims(t, 'test'), [])).toEqual([]);
    expect(checkClaims(claims(t, 'test'), [read('README.md')])).toEqual([]);
    expect(checkClaims(claims('I edited README.md.'), [])[0]!.reason).toBe('no record of a file edit this turn');
    expect(checkClaims(claims('I added a test.'), [read('a.ts')])[0]!.reason).toBe('no record of a file edit this turn');
    expect(checkClaims(claims('I edited README.md.'), [edit('README.md')])).toEqual([]);
    expect(checkClaims(claims('I added a test.'), [edit('test/a.test.ts')])).toEqual([]);
    expect(checkClaims(claims('I added no tests but edited README.md.'), [])[0]!.reason).toBe('no record of a file edit this turn');
    expect(checkClaims(claims('I added no tests but edited README.md.'), [edit('README.md')])).toEqual([]);
  });

  it('a change claim needs an edit that worked', () => {
    expect(checkClaims(claims('I fixed it.'), [edit('src/a.ts')])).toEqual([]);
    expect(checkClaims(claims('I fixed it.'), [read('src/a.ts'), edit('src/a.ts', false)])[0]!.reason).toBe('no record of a file edit this turn');
  });

  it('a file claim needs that file read or edited, by full path or relative path', () => {
    const c = claims('`src/a.ts` exports multiply.', 'plan');
    expect(checkClaims(c, [read('/work/wt/src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [read('src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [run('cat src/a.ts')])).toHaveLength(1); // a command that names it is not a read (ADR 0012)
    expect(checkClaims(c, [read('src/b.ts')])[0]!.reason).toBe('no record of reading src/a.ts this turn');
    expect(checkClaims(c, [read('/work/wt/xsrc/a.ts')])).toHaveLength(1); // a different folder with the same ending
  });

  it('each unbacked path of one sentence is its own finding', () => {
    const c = claims('`a.ts` and `b.ts` both define Foo.', 'plan');
    expect(checkClaims(c, [read('a.ts')]).map((f) => f.reason)).toEqual(['no record of reading b.ts this turn']);
  });

  it('a review pass needs a read or a diff', () => {
    const c = claims('Looks right.\nVERDICT: PASS', 'review');
    expect(checkClaims(c, [read('src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [run('git diff main...HEAD')])).toEqual([]);
    expect(checkClaims(c, [run('ls src')])).toHaveLength(1);
    expect(checkClaims(c, [])).toHaveLength(1);
  });
});

describe('what is shown', () => {
  it('flattens and clips text for people, and drops hidden characters', () => {
    const t = clean(`a\n\n\tb‮c​d ${'x'.repeat(500)}`, 50);
    expect(t).toHaveLength(50);
    expect(t).not.toMatch(/[\n\t‮​]/);
  });

  it('lists distinct records and counts the rest', () => {
    const recs = [read('a.ts'), read('a.ts'), run('pnpm test', false), ...Array.from({ length: 20 }, (_, n) => read(`f${n}.ts`))];
    const lines = evidenceLines(recs);
    expect(lines.slice(0, 3)).toEqual(['read a.ts', 'ran pnpm test (failed)', 'read f0.ts']);
    expect(lines).toHaveLength(13);
    expect(lines.at(-1)).toMatch(/^\.\.\. and \d+ more$/);
    expect(evidenceSummary([])).toBe('Evidence this turn: no tool calls recorded');
    expect(evidenceSummary(recs)).toBe('Evidence this turn: 22 read, 1 commands run (1 failed or without a result)');
  });

  it('logs every record in order, repeats kept, nothing cut', () => {
    const long = `npx playwright test ${'x'.repeat(400)}`;
    const recs = [read('a.ts'), read('a.ts'), run('pnpm test', false), ...Array.from({ length: 20 }, (_, n) => read(`f${n}.ts`)), run(long), { tool: 'Grep', kind: 'other' as const, target: 'q', ok: false }];
    const log = evidenceLog(recs);
    expect(log).toHaveLength(recs.length);
    expect(log.slice(0, 3)).toEqual(['read a.ts', 'read a.ts', 'ran pnpm test (failed)']);
    expect(log.at(-2)).toMatch(/^ran npx playwright test x+… \(ok\)$/);
    expect(log.at(-2)!.length).toBeLessThanOrEqual('ran '.length + 300 + ' (ok)'.length);
    expect(log.at(-1)).toBe('used Grep (no result)');
    expect(log.some((l) => l.startsWith('...'))).toBe(false);
    expect(evidenceLog([])).toEqual([]);
  });

  it('evidenceLines and evidenceLog format a record the same way, through recordLine, as before it was shared (review of #112)', () => {
    // The format both functions had before recordLine, copied here as it was, so the refactor is checked against the old output.
    const VERBS = { read: 'read', search: 'searched', edit: 'edited', run: 'ran', other: 'used' } as const;
    const before = (r: EvidenceRecord, n: number) =>
      `${VERBS[r.kind]} ${r.kind === 'other' ? clean(r.tool, 40) : clean(r.target, n)}${r.kind === 'run' ? (r.ok ? ' (ok)' : ' (failed)') : r.ok ? '' : ' (no result)'}`;
    const targets = ['a.ts', '', `src/${'y'.repeat(400)}.ts`, 'a\u200bb\u202ec\n\td  e', `\u{1F916}${'z'.repeat(298)}\u{1F916}`];
    const recs: EvidenceRecord[] = [];
    for (const kind of ['read', 'search', 'edit', 'run', 'other'] as const)
      for (const ok of [true, false])
        for (const target of targets) recs.push({ tool: kind === 'other' ? `Web\u200bFetch${'T'.repeat(60)}` : 'Tool', kind, target, ok });
    recs.push({ ...run('npx playwright test', false), out: 'Exit code 1 boom' });
    expect(recs.map((r) => recordLine(r, 140))).toEqual(recs.map((r) => before(r, 140)));
    expect(recs.map((r) => recordLine(r, 300))).toEqual(recs.map((r) => before(r, 300)));
    const distinct = [...new Set(recs.map((r) => before(r, 140)))];
    expect(evidenceLines(recs, 1000)).toEqual(distinct);
    expect(evidenceLog(recs)).toEqual(recs.map((r) => (r.out ? `${before(r, 300)} → ${r.out}` : before(r, 300))));
    // And the exact text of each kind, pinned.
    expect(evidenceLog([read('a.ts'), read('b.ts', false), { tool: 'Grep', kind: 'search', target: 'foo', ok: true }, edit('c.ts', false), run('ls'), run('x', false), { tool: 'Web\u200bFetch', kind: 'other', target: 'u', ok: false }])).toEqual([
      'read a.ts',
      'read b.ts (no result)',
      'searched foo',
      'edited c.ts (no result)',
      'ran ls (ok)',
      'ran x (failed)',
      'used Web Fetch (no result)', // a hidden character becomes a space
    ]);
  });

  it('keeps a failed run\'s output for the log only, never on a record that worked or that is not a run', () => {
    const recs = parseRecords([
      { ...run('npx playwright test', false), out: 'Exit code 1 boom' },
      { ...run('pnpm test'), out: 'should vanish' },
      { ...read('a.ts', false), out: 'should vanish' },
      { ...run('ls', false), out: 7 },
    ]);
    expect(recs).toEqual([{ ...run('npx playwright test', false), out: 'Exit code 1 boom' }, run('pnpm test'), read('a.ts', false), run('ls', false)]);
    expect(evidenceLog(recs)[0]).toBe('ran npx playwright test (failed) → Exit code 1 boom');
    expect(evidenceLines(recs)[0]).toBe('ran npx playwright test (failed)'); // the card and the PR never show it
    expect(checkClaims(findClaims('Ran the suite. All tests pass.', 'test'), recs.slice(0, 1)).length).toBeGreaterThan(0); // and it is not evidence
  });

  it('parseRecords keeps only well-formed records', () => {
    expect(parseRecords('nope')).toEqual([]);
    expect(parseRecords([read('a'), { tool: 'Bash', kind: 'run', target: 'x' }, null, 7, { tool: 'T', kind: 'bogus', target: '', ok: true }, { ...run('ls'), extra: 1 }])).toEqual([read('a'), run('ls')]);
  });
});

// A reviewer that runs `git diff <base> HEAD` has seen every file the diff prints. The worker keeps the
// `diff --git a/<path> b/<path>` headers of a successful Bash result as `diffPaths`; the gate counts them
// only when the command itself is a git diff or show.
describe('a file shown by a git diff counts as read', () => {
  const claims = (t: string, stage = 'build') => findClaims(t, stage);
  // These tests are about the command text, so every header a record printed is taken as a file the kernel lists as changed.
  // The tests of the kernel's list itself are in the next describe and call the real checkClaims.
  const checkClaims = (c: Claim[], records: EvidenceRecord[], repo?: RepoFacts) => checkExact(c, records, repo, printed(records));
  const diff = (target: string, diffPaths: string[], ok = true): EvidenceRecord => ({ ...run(target, ok), diffPaths });
  // What the review stage of job 9628d02c ran: the full diff, then the log and the stat.
  const REVIEW = [
    diff('git diff 0f9c2565 HEAD', ['package-lock.json', 'src/chunk.js', 'test/chunk.test.js']),
    run('git log --oneline 0f9c2565..HEAD && git diff --stat 0f9c2565..HEAD'),
  ];

  it('job 9628d02c review: src/chunk.js, shown by the full diff, is not "no record of reading"', () => {
    const c = claims('`src/chunk.js` exports chunk and throws on a size below 1.\nVERDICT: PASS', 'review');
    expect(c.map((x) => x.kind)).toEqual(['file', 'looked']);
    expect(checkClaims(c, REVIEW)).toEqual([]);
  });

  it('job 9628d02c review: package-lock.json, shown by the full diff, is not "no record of reading"', () => {
    const c = claims('package-lock.json contains only the lockfile entries for chunk.\nVERDICT: PASS', 'review');
    expect(c.map((x) => x.kind)).toEqual(['file', 'looked']);
    expect(checkClaims(c, REVIEW)).toEqual([]);
  });

  it('a git diff --stat alone does not count as reading a file, so the claim still warns', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    expect(checkClaims(c, [run('git diff --stat 0f9c2565 HEAD')]).map((f) => f.reason)).toEqual(['no record of reading src/chunk.js this turn']);
    expect(checkClaims(c, [run('git log --oneline 0f9c2565..HEAD && git diff --stat 0f9c2565..HEAD')])).toHaveLength(1);
    // the stat prints no diff headers, so the worker gives it no diffPaths
    expect(checkClaims(c, [diff('git diff --stat 0f9c2565 HEAD', [])])).toHaveLength(1);
  });

  it('only a successful git diff or show that printed that file counts', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    expect(checkClaims(c, [diff('git diff 0f9c2565 HEAD', ['src/chunk.js'], false)])).toHaveLength(1); // failed
    expect(checkClaims(c, [diff('git diff 0f9c2565 HEAD', ['src/other.js'])])).toHaveLength(1); // another file
    expect(checkClaims(c, [diff('git diff 0f9c2565 HEAD', ['xsrc/chunk.js'])])).toHaveLength(1); // same ending, other folder
    expect(checkClaims(c, [diff('cat notes.md', ['src/chunk.js'])])).toHaveLength(1); // headers printed by something that is not git
    expect(checkClaims(c, [diff('echo x; git diff --stat', ['src/chunk.js'])])).toHaveLength(1); // a non-git segment could have printed them
    expect(checkClaims(c, [diff('git diff --stat && cat review.md', ['src/chunk.js'])])).toHaveLength(1);
    expect(checkClaims(c, [diff('git status', ['src/chunk.js'])])).toHaveLength(1); // git, but not a diff or show
    expect(checkClaims(c, [{ ...read('notes.md'), diffPaths: ['src/chunk.js'] }])).toHaveLength(1); // only a command's output counts
    expect(checkClaims(c, [diff('git show HEAD', ['src/chunk.js'])])).toEqual([]);
    expect(checkClaims(c, [diff('cd /work/wt && git --no-pager diff main...HEAD | head -400', ['src/chunk.js'])])).toEqual([]);
    expect(checkClaims(c, [diff('git -C /work/wt diff HEAD~1', ['src/chunk.js'])])).toEqual([]);
    expect(checkClaims(claims('`chunk.js` exports chunk.', 'review'), [diff('git diff HEAD~1', ['src/chunk.js'])])).toEqual([]);
  });

  it('a git command that can print file or message text at the start of a line counts for nothing', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    const counts = (cmd: string) => checkClaims(c, [diff(cmd, ['src/chunk.js'])]).length === 0;
    for (const cmd of [
      'git diff --word-diff HEAD~1', // context lines are not prefixed
      'git diff --word-diff=plain HEAD~1',
      'git diff --color-words HEAD~1',
      "git diff --output-indicator-context='' HEAD~1",
      'git diff --output=/tmp/d HEAD~1',
      "git diff --line-prefix='' HEAD~1",
      'git diff --src-prefix=a/ --dst-prefix=b/ HEAD~1',
      'git diff --ext-diff HEAD~1',
      'git diff --textconv HEAD~1',
      'git show HEAD:notes.md', // the file itself
      "git show 'HEAD:notes.md'",
      'git diff HEAD:a.md HEAD:b.md',
      'git show --format=%B HEAD', // the commit message, not indented
      'git show --pretty=format:%B HEAD',
      'git cat-file -p HEAD:notes.md',
      'git log --format=%B -1',
      'git log -p -1',
      'git status && git diff HEAD~1', // any other git command in the chain
      "git -c alias.x='!cat notes.md' x",
      'git -c diff.external=cat diff HEAD~1',
      'GIT_EXTERNAL_DIFF=cat git diff HEAD~1',
      'cd /work/wt && GIT_EXTERNAL_DIFF=cat git diff HEAD~1',
      'cat notes.md & git diff HEAD~1', // a lone & is not split by segments()
      'git diff $(cat notes.md)',
      'git diff `cat notes.md`',
      'git diff HEAD~1 <(cat notes.md)',
      `git diff ${'x'.repeat(290)} ; cat notes.md`.slice(0, 300), // cut by the worker: the end is unknown
      `git diff ${'x'.repeat(295)}`,
    ]) expect(counts(cmd), cmd).toBe(false);
    for (const cmd of ['git diff HEAD~1', 'git diff 0f9c2565 HEAD 2>&1 | head -400', 'git diff --stat -p HEAD~1', 'git show --stat -p HEAD', 'git diff --no-textconv HEAD~1', 'git diff -- src/chunk.js']) {
      expect(counts(cmd), cmd).toBe(true);
    }
  });

  // Issue #74, route 1: head and tail read a file when they are given a bare operand, and that file can hold a planted header.
  it('head and tail take only a line count, so a number given as a file name counts for nothing', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    const counts = (cmd: string) => checkClaims(c, [diff(cmd, ['src/chunk.js'])]).length === 0;
    for (const cmd of [
      'git diff HEAD~1 -- a | head 200', // reads a file named 200
      'git diff HEAD~1 | head -5 200',
      'git diff HEAD~1 | head -n 5 200',
      'git diff HEAD~1 | head -c 5 200',
      'git diff HEAD~1; tail 42',
      'git diff HEAD~1 | tail planted.txt',
      'git diff HEAD~1 | head -c 4000', // a byte cut can end a line early, so what follows starts a line of its own
      'git diff HEAD~1 | head -c4000',
      'git diff HEAD~1 | tail -c 4000',
      'git diff HEAD~1 | tail -c4000',
      'git diff HEAD~1 | head -n',
      'git diff HEAD~1 | head -n +5',
      'git diff HEAD~1 | head -q -5',
      'git diff HEAD~1 | head -5 -5',
      'git diff HEAD~1 | head -n 5 -n 6',
      'git diff HEAD~1 | head -- 200',
      'git diff HEAD~1 | head -n 5 -',
    ]) expect(counts(cmd), cmd).toBe(false);
    for (const cmd of [
      'git diff HEAD~1 | head -400',
      'git diff HEAD~1 | head -n 400',
      'git diff HEAD~1 | head -n400',
      'git diff HEAD~1 | tail -n 50',
      'git diff HEAD~1 | tail -50',
      'git diff HEAD~1 | head',
    ]) expect(counts(cmd), cmd).toBe(true);
  });

  // Issue #74, route 3: a committed file whose path is shaped like a header line.
  it('a diff path with a header line inside it is not taken for the file its end spells', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    const shows = (...paths: string[]) => checkClaims(c, [diff('git diff HEAD~1', paths)]).length === 0;
    expect(shows('src/chunk.js')).toBe(true);
    expect(shows('diff --git a/src/chunk.js b/src/chunk.js')).toBe(false); // what `git show` prints for a committed file with that name
    expect(shows('x diff --git a/src/chunk.js b/src/chunk.js')).toBe(false);
    expect(shows('a/src/chunk.js b/src/chunk.js')).toBe(false);
    expect(shows('lib b/src/chunk.js')).toBe(false);
    expect(shows('xsrc/chunk.js')).toBe(false);
    // A claim written as the tail of a repo path still matches it, as before.
    expect(shows('lib/src/chunk.js')).toBe(true);
    expect(checkClaims(claims('`chunk.js` exports chunk.', 'review'), [diff('git diff HEAD~1', ['src/chunk.js'])])).toEqual([]);
    expect(checkClaims(claims('`./src/chunk.js` exports chunk.', 'review'), [diff('git diff HEAD~1', ['src/chunk.js'])])).toEqual([]);
  });

  it('what real git prints for a committed file named like a header (plain show) backs nothing', () => {
    const name = 'diff --git a/src/chunk.js b/src/chunk.js';
    const shown = `diff --git a/${name} b/${name}\nnew file mode 100644\n+y`; // `git show HEAD` of a commit that adds that file
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    expect(diffPathsOf(shown)).toEqual([name]);
    expect(checkClaims(c, [diff('git show HEAD', diffPathsOf(shown))]).length).toBe(1);
  });

  it('--name-only prints a path with no prefix, so a path shaped like a header would count: it counts for nothing', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    for (const cmd of ['git show --name-only HEAD', 'git diff --name-only HEAD~1', 'git show --name-only --format= HEAD']) {
      expect(checkClaims(c, [diff(cmd, ['src/chunk.js'])]).length, cmd).toBe(1);
    }
    for (const cmd of ['git diff --name-status HEAD~1', 'git diff --numstat HEAD~1', 'git show --stat HEAD']) {
      expect(checkClaims(c, [diff(cmd, ['src/chunk.js'])]).length, cmd).toBe(0);
    }
  });

  // Review of #93: with -z git prints a path as it is, newline and all, so a committed path with a newline in it makes a real header line.
  it('-z prints a path unquoted, so a path with a newline in it can make a header line: it counts for nothing', () => {
    const c = claims('`src/chunk.js` exports chunk.', 'review');
    // what real git printed for a commit that added a file called "zz\ndiff --git a/src/chunk.js b/src/chunk.js"
    const printed = 'diff --git a/src/chunk.js b/src/chunk.js';
    expect(diffPathsOf(`1\t0\tzz\n${printed}\0`)).toContain('src/chunk.js'); // the worker reads it as a real header
    for (const cmd of [
      'git diff --numstat -z HEAD~1',
      'git diff --raw -z HEAD~1',
      'git diff --name-status -z HEAD~1',
      'git show --numstat -z --format= HEAD',
      'git diff -z HEAD~1',
      'git diff -pz HEAD~1',
      'git diff -zp HEAD~1',
      'git diff --stat -z HEAD~1',
      'git diff HEAD~1 -z',
      'git diff HEAD~1 -- a | head -n 5 -z',
    ]) expect(checkClaims(c, [diff(cmd, ['src/chunk.js'])]).length, cmd).toBe(1);
    // Other short options, and a path that merely has a z in it, still count.
    for (const cmd of ['git diff -U3 HEAD~1', 'git diff -p HEAD~1', 'git diff HEAD~1 -- src/zebra.js', 'git diff --numstat HEAD~1']) {
      expect(checkClaims(c, [diff(cmd, ['src/chunk.js'])]).length, cmd).toBe(0);
    }
  });

  it('build attempt 2 of the same job: divide.js was never read, shown or edited, so that warning is true', () => {
    const records = [
      read('/work/wt/src/chunk.js'),
      read('/work/wt/test/chunk.test.js'),
      read('/work/wt/package-lock.json'),
      read('/work/wt/src/multiply.js'),
      read('/work/wt/test/multiply.test.js'),
      run('cat package.json'),
      run('cat .github/workflows/ci.yml'),
    ];
    const c = claims('Like multiply.js, divide.js exports one function and its test lives next to it.', 'build');
    expect(checkClaims(c, records).map((f) => f.reason)).toEqual(['no record of reading divide.js this turn']);
  });

  it('parseRecords keeps diffPaths only as a list of strings, and drops a bad one without dropping the record', () => {
    expect(parseRecords([diff('git diff', ['a.ts', 'b.ts'])])).toEqual([diff('git diff', ['a.ts', 'b.ts'])]);
    expect(parseRecords([{ ...run('git diff'), diffPaths: 'a.ts' }, { ...run('git show'), diffPaths: ['a.ts', 7] }])).toEqual([run('git diff'), run('git show')]);
    expect(parseRecords([diff('git diff', Array.from({ length: 300 }, (_, n) => `f${n}.ts`))])[0]!.diffPaths).toHaveLength(200);
  });
});

describe('from the real worker stream to the gate', () => {
  it('job 9628d02c review: the full git diff backs src/chunk.js and package-lock.json, the stat alone does not', () => {
    const line = (o: unknown) => JSON.stringify(o);
    const use = (id: string, command: string) => line({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
    const answer = (id: string, content: string) => line({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content, is_error: false }] } });
    const diffOut = 'diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\ndiff --git a/src/chunk.js b/src/chunk.js\n+export function chunk() {}';
    const statOut = 'abc123 add chunk\n src/chunk.js      | 12 ++++++\n package-lock.json |  4 ++';
    const text = '`src/chunk.js` exports chunk. package-lock.json contains only the lockfile entries for chunk.\nVERDICT: PASS';
    const stream = (...lines: string[]) => [...lines, line({ type: 'result', is_error: false, result: text, session_id: 's' })].join('\n');
    const stat = [use('t2', 'git log --oneline 0f9c2565..HEAD && git diff --stat 0f9c2565..HEAD'), answer('t2', statOut)];

    const full = parseRecords(parseClaudeOutput(stream(use('t1', 'git diff 0f9c2565 HEAD'), answer('t1', diffOut), ...stat)).evidence);
    expect(checkClaims(findClaims(text, 'review'), full, undefined, ['package-lock.json', 'src/chunk.js'])).toEqual([]);

    const statOnly = parseRecords(parseClaudeOutput(stream(...stat)).evidence);
    expect(checkClaims(findClaims(text, 'review'), statOnly).map((f) => f.reason)).toEqual([
      'no record of reading src/chunk.js this turn',
      'no record of reading package-lock.json this turn',
    ]);
  });
});

// Job 99507748 (a lodash-based chunk helper): three stages named `lodash/chunk.js`, a package import specifier that resolves
// into node_modules. It is not a file in the repo and no stage said it read it, yet each got "no record of reading".
describe('a package import specifier is not a file claim', () => {
  const claims = (t: string, stage = 'build') => findClaims(t, stage);
  const reasons = (t: string, records: EvidenceRecord[], repo?: RepoFacts, stage = 'build') => checkClaims(claims(t, stage), records, repo, printed(records)).map((f) => f.reason);
  const CRITIQUE = "**Change before building:** Specify the lodash import style (prefer `import chunk from 'lodash/chunk.js'` over a named import).";
  const BUILD = '- `src/chunk.js` — `chunk` helper re-exporting `lodash/chunk.js` (avoids the ESM/CJS named-export interop problem).';
  const REVIEW = '- `src/chunk.js` — delegates to `lodash/chunk.js`, matching the one-function-per-file export style of lodash.';
  const BUILT = [run('npm install lodash'), edit('package.json'), edit('src/chunk.js')];
  const REVIEWED = [{ ...run('git diff 0f9c2565 HEAD'), diffPaths: ['package.json', 'src/chunk.js'] }];
  // What the worker read from that worktree: lodash in package.json, no `lodash` folder outside node_modules.
  const REPO: RepoFacts = { dirs: ['src', 'test'], deps: ['lodash'] };
  const LODASH = 'no record of reading lodash/chunk.js this turn';

  it('without worktree facts the three sentences warn, as before (fail closed)', () => {
    expect(reasons(CRITIQUE, [], undefined, 'critique')).toEqual([LODASH]);
    expect(reasons(BUILD, BUILT)).toEqual([LODASH]);
    expect(reasons(REVIEW, REVIEWED, undefined, 'review')).toEqual([LODASH]);
  });

  it('job 99507748: with lodash a dependency and no lodash folder in the repo, none of the three warns', () => {
    expect(reasons(CRITIQUE, [], REPO, 'critique')).toEqual([]);
    expect(reasons(BUILD, BUILT, REPO)).toEqual([]);
    expect(reasons(REVIEW, REVIEWED, REPO, 'review')).toEqual([]);
  });

  it('a quoted import in the sentence is enough when lodash is not (yet) a dependency; a bare mention is not', () => {
    const noDeps: RepoFacts = { dirs: ['src', 'test'], deps: [] };
    expect(reasons(CRITIQUE, [], noDeps, 'critique')).toEqual([]);
    expect(reasons(CRITIQUE, [], { dirs: ['src'] }, 'critique')).toEqual([]); // package.json unreadable: the quote still counts
    expect(reasons(BUILD, BUILT, noDeps)).toEqual([LODASH]);
    expect(reasons(BUILD, BUILT, { dirs: ['src'] })).toEqual([LODASH]);
    expect(reasons("`src/chunk.js` imports `lodash/chunk.js` via `require('lodash/chunk.js')`.", [edit('src/chunk.js')], noDeps)).toEqual([]);
    expect(reasons("`src/chunk.js` contains `export { default } from 'lodash/chunk.js'`.", [edit('src/chunk.js')], noDeps)).toEqual([]);
    // A quote of something else does not make this path a specifier.
    expect(reasons("`src/chunk.js` contains `import x from 'lodash'` and `lodash/chunk.js`.", [edit('src/chunk.js')], noDeps)).toEqual([LODASH]);
  });

  it('a repo file still needs a record, whatever the dependencies or quotes say', () => {
    const t = "`src/chunk.js` exports chunk, as in `import chunk from 'src/chunk.js'`.";
    expect(reasons(t, [], { dirs: ['src'], deps: ['src'] })).toEqual(['no record of reading src/chunk.js this turn']);
    expect(reasons(BUILD, [], REPO)).toEqual(['no record of reading src/chunk.js this turn']);
  });

  it('a path written with ./, ../ or / is a path, not a specifier', () => {
    const imp = (p: string) => `\`src/chunk.js\` contains \`import chunk from '${p}'\`.`;
    expect(reasons(imp('./lodash/chunk.js'), [edit('src/chunk.js')], REPO)).toEqual([LODASH]);
    expect(reasons('`./lodash/chunk.js` exports chunk.', [], REPO)).toEqual([LODASH]);
    expect(reasons(imp('../lodash/chunk.js'), [edit('src/chunk.js')], REPO)).toEqual(['no record of reading ../lodash/chunk.js this turn']);
    expect(reasons('`/lodash/chunk.js` exports chunk.', [], REPO)).toEqual(['no record of reading /lodash/chunk.js this turn']);
    // The same path once with ./ and once bare: the ./ wins.
    expect(reasons('`./lodash/chunk.js` exports chunk, like `lodash/chunk.js`.', [], REPO)).toEqual([LODASH]);
    expect(reasons('`lodash/../src/a.js` exports a.', [], REPO)).toEqual(['no record of reading lodash/../src/a.js this turn']);
  });

  it('a folder in the repo with the package name makes it a repo path, so it still warns', () => {
    const t = '`lib/util.js` exports util.';
    expect(reasons(t, [], { dirs: ['lib', 'src'], deps: [] })).toEqual(['no record of reading lib/util.js this turn']);
    expect(reasons(t, [], { dirs: ['lib', 'src'], deps: ['lib'] })).toEqual(['no record of reading lib/util.js this turn']);
    expect(reasons("`lib/util.js` contains `import u from 'lib/util.js'`.", [], { dirs: ['lib'], deps: [] })).toEqual(['no record of reading lib/util.js this turn']);
    expect(reasons(t, [], { dirs: ['src'], deps: [] })).toEqual(['no record of reading lib/util.js this turn']); // no folder, but no signal either
    expect(reasons(t, [read('lib/util.js')], { dirs: ['lib'], deps: [] })).toEqual([]);
    expect(reasons(REVIEW, REVIEWED, { dirs: ['lodash', 'src'], deps: ['lodash'] }, 'review')).toEqual([LODASH]); // a lodash/ folder of the repo's own
    expect(reasons(REVIEW, REVIEWED, { dirs: ['Lodash', 'src'], deps: ['lodash'] }, 'review')).toEqual([LODASH]); // in any case, for a case-insensitive disk
  });

  it('a scoped package is handled like lodash', () => {
    const t = '`src/a.js` re-exports `@scope/pkg/file.js` (the named-export path).';
    const S = 'no record of reading @scope/pkg/file.js this turn';
    expect(reasons(t, [edit('src/a.js')], { dirs: ['src'], deps: ['@scope/pkg'] })).toEqual([]);
    expect(reasons("`src/a.js` contains `import f from '@scope/pkg/file.js'`.", [edit('src/a.js')], { dirs: ['src'], deps: [] })).toEqual([]);
    expect(reasons(t, [edit('src/a.js')], { dirs: ['src'], deps: ['@scope/other'] })).toEqual([S]);
    expect(reasons(t, [edit('src/a.js')], { dirs: ['src', '@scope'], deps: ['@scope/pkg'] })).toEqual([S]);
    expect(reasons(t, [edit('src/a.js')])).toEqual([S]);
  });

  it('node_modules/ written out stays a file path, and a read of it still backs the claim', () => {
    const t = '`node_modules/lodash/chunk.js` exports chunk.';
    expect(reasons(t, [], REPO)).toEqual(['no record of reading node_modules/lodash/chunk.js this turn']);
    expect(reasons(t, [read('/work/wt/node_modules/lodash/chunk.js')], REPO)).toEqual([]);
  });

  it('a sentence that says it read or opened the file still needs the read', () => {
    expect(reasons('I read `lodash/chunk.js` and it exports chunk.', [], REPO)).toEqual([LODASH]);
    expect(reasons("I opened `lodash/chunk.js`, which `import chunk from 'lodash/chunk.js'` loads.", [], REPO)).toEqual([LODASH]);
    expect(reasons('I read `lodash/chunk.js`.', [read('node_modules/lodash/chunk.js')], REPO)).toEqual([]);
  });

  it('a package name with no file after it is not a specifier: the gate cannot tell it from a repo file', () => {
    expect(packageOf('lodash/chunk.js')).toBe('lodash');
    expect(packageOf('@scope/pkg/file.js')).toBe('@scope/pkg');
    for (const p of ['chunk.js', 'Lodash/chunk.js', '_x/a.js', '.bin/a.js', 'node_modules/lodash/chunk.js', 'a/node_modules/b.js', 'a/./b.js', 'a//b.js', '@scope/pkg.js']) expect(packageOf(p)).toBeUndefined();
    expect(reasons("`chart.js` is what `import Chart from 'chart.js'` loads, and it exports Chart.", [], { dirs: [], deps: ['chart.js'] })).toEqual(['no record of reading chart.js this turn']);
  });

  it('stays fast on 1 MB of import, require and from built to keep the specifier scan busy', () => {
    const repo: RepoFacts = { dirs: [], deps: [] };
    for (const t of [
      `\`a.ts\` imports ${'import '.repeat(1)}${' '.repeat(1_000_000)}x`,
      `\`a.ts\` imports ${'import {a, '.repeat(90_000)}`,
      `\`a.ts\` imports ${'require ( '.repeat(100_000)}`,
      `\`a.ts\` imports ${'import x from '.repeat(70_000)}`,
    ]) {
      const t0 = performance.now();
      checkClaims(findClaims(t, 'build'), [], repo);
      // A wide budget: the bounded scan takes milliseconds, and a scan per space would take minutes. Not a timing of the machine.
      expect(performance.now() - t0).toBeLessThan(20_000);
    }
  });

  it('parseRepoFacts takes only the exact shape, and a bad one is no facts', () => {
    expect(parseRepoFacts({ dirs: ['src'], deps: ['lodash'] })).toEqual({ dirs: ['src'], deps: ['lodash'] });
    expect(parseRepoFacts({ dirs: ['src'] })).toEqual({ dirs: ['src'] });
    for (const bad of [undefined, null, 'src', [], { deps: ['lodash'] }, { dirs: 'src' }, { dirs: ['src', 1] }, { dirs: ['src'], deps: 'lodash' }, { dirs: ['src'], deps: [null] }, { dirs: [''] }, { dirs: ['a'.repeat(215)] }, { dirs: ['src'], deps: ['a'.repeat(215)] }, { dirs: Array.from({ length: 2001 }, (_, n) => `d${n}`) }]) {
      expect(parseRepoFacts(bad)).toBeUndefined();
    }
  });
});

describe('from the real worktree facts to the gate', () => {
  it('job 99507748: a worktree with lodash installed and src/chunk.js importing it', async () => {
    const wt = mkdtempSync(join(tmpdir(), 'bulig-facts-'));
    try {
      mkdirSync(join(wt, 'src'));
      mkdirSync(join(wt, 'node_modules', 'lodash'), { recursive: true });
      writeFileSync(join(wt, 'node_modules', 'lodash', 'chunk.js'), 'module.exports = function chunk() {};\n');
      writeFileSync(join(wt, 'src', 'chunk.js'), "import chunk from 'lodash/chunk.js';\nexport default chunk;\n");
      writeFileSync(join(wt, 'package.json'), JSON.stringify({ name: 'chunky', dependencies: { lodash: '^4.17.21' } }));
      const repo = parseRepoFacts(await repoFactsOf(wt));
      expect(repo).toEqual({ dirs: ['src'], deps: ['lodash'] });
      const review = '- `src/chunk.js` — delegates to `lodash/chunk.js`, matching the one-function-per-file export style of lodash.';
      expect(checkClaims(findClaims(review, 'review'), [read('src/chunk.js')], repo)).toEqual([]);
      expect(checkClaims(findClaims(review, 'review'), [], repo).map((f) => f.reason)).toEqual(['no record of reading src/chunk.js this turn']);
      // A lodash folder of the repo's own, or a symlink with that name, makes lodash/chunk.js a repo path again.
      symlinkSync(join(wt, 'node_modules', 'lodash'), join(wt, 'src', 'lodash'));
      const linked = parseRepoFacts(await repoFactsOf(wt));
      expect(linked?.dirs).toEqual(['lodash', 'src']);
      expect(checkClaims(findClaims(review, 'review'), [read('src/chunk.js')], linked).map((f) => f.reason)).toEqual(['no record of reading lodash/chunk.js this turn']);
    } finally {
      rmSync(wt, { recursive: true, force: true });
    }
  });
});

// ADR 0012: a header backs a file only if the file is also in the list of paths the kernel says the job changed.
describe('the kernel\'s changedPaths decide which diff headers count', () => {
  const c = findClaims('`src/chunk.js` exports chunk.', 'review');
  const diff = (target: string, diffPaths: string[], ok = true): EvidenceRecord => ({ ...run(target, ok), diffPaths });
  const unbacked = ['no record of reading src/chunk.js this turn'];
  const reasons = (records: EvidenceRecord[], changed?: readonly string[]) => checkClaims(c, records, undefined, changed).map((f) => f.reason);

  it('a header for a file in changedPaths backs the claim', () => {
    expect(reasons([diff('git diff HEAD~1', ['src/chunk.js'])], ['src/chunk.js'])).toEqual([]);
    expect(reasons([diff('git show HEAD', ['src/chunk.js', 'src/other.js'])], ['src/other.js', 'src/chunk.js'])).toEqual([]);
  });

  it('a header for a file that is not in changedPaths does not back it', () => {
    expect(reasons([diff('git diff HEAD~1', ['src/chunk.js'])], ['src/other.js'])).toEqual(unbacked);
    expect(reasons([diff('git diff HEAD~1', ['src/chunk.js'])], [])).toEqual(unbacked); // a plan stage: nothing changed yet
  });

  it('no changedPaths at all means the diff never backs', () => {
    expect(reasons([diff('git diff HEAD~1', ['src/chunk.js'])])).toEqual(unbacked);
    expect(reasons([diff('git diff HEAD~1', ['src/chunk.js'])], undefined)).toEqual(unbacked);
  });

  it('a diff limited to another path does not back the claim, even when the claim\'s file is in changedPaths', () => {
    // `git diff HEAD~1 -- other.ts` prints a header for other.ts only
    expect(reasons([diff('git diff HEAD~1 -- src/other.js', ['src/other.js'])], ['src/chunk.js', 'src/other.js'])).toEqual(unbacked);
  });

  it('the exact header path must be in changedPaths, not the claim\'s text', () => {
    // The claim is the tail of the header path, which matches as before. The list must hold that header path.
    const tail = findClaims('`chunk.js` exports chunk.', 'review');
    const check = (header: string, changed: string[]) => checkClaims(tail, [diff('git diff HEAD~1', [header])], undefined, changed).length === 0;
    expect(check('src/chunk.js', ['src/chunk.js'])).toBe(true);
    expect(check('src/chunk.js', ['chunk.js'])).toBe(false); // the claim's own text is in the list, the header path is not
    expect(check('src/chunk.js', ['lib/chunk.js'])).toBe(false);
    expect(check('src/chunk.js', ['./src/chunk.js'])).toBe(false);
  });

  it('a header that is not a real match for the claim still does not back it, whatever the list says', () => {
    const name = 'diff --git a/src/chunk.js b/src/chunk.js';
    expect(reasons([diff('git show HEAD', [name])], [name])).toEqual(unbacked);
    expect(reasons([diff('git diff HEAD~1', ['xsrc/chunk.js'])], ['xsrc/chunk.js'])).toEqual(unbacked);
  });

  it('the command text rules still apply: a stat, a failed run or a non-git command backs nothing', () => {
    const changed = ['src/chunk.js'];
    expect(reasons([diff('git diff HEAD~1', ['src/chunk.js'], false)], changed)).toEqual(unbacked);
    expect(reasons([diff('cat notes.md', ['src/chunk.js'])], changed)).toEqual(unbacked);
    expect(reasons([diff('git diff --name-only HEAD~1', ['src/chunk.js'])], changed)).toEqual(unbacked);
  });

  it('a turn that ran git config and then a diff keeps the diff (the old doubt rule is gone)', () => {
    const changed = ['src/chunk.js'];
    const shown = diff('git diff HEAD~1', ['src/chunk.js']);
    for (const other of [run('git config user.name x'), run('git config diff.external ./plant.sh'), edit('/work/wt/.gitattributes'), run(`git diff ${'x'.repeat(300)}`), { tool: 'evidence-doubt', kind: 'other' as const, target: '', ok: true }]) {
      expect(reasons([other, shown], changed), other.target).toEqual([]);
      expect(reasons([shown, other], changed), other.target).toEqual([]);
    }
  });

  it('a planted header for a file the job did not change backs nothing, and a real read still does', () => {
    // `git config diff.external` made git print a header for src/chunk.js, which nobody changed
    const planted = [run('git config diff.external ./plant.sh'), diff('git diff HEAD~1', ['src/chunk.js'])];
    expect(reasons(planted, ['src/other.js'])).toEqual(unbacked);
    expect(reasons([...planted, read('src/chunk.js')], ['src/other.js'])).toEqual([]);
  });

  it('parseChangedPaths takes a list of strings and nothing else', () => {
    expect(parseChangedPaths(['a.ts', 'src/b.ts'])).toEqual(['a.ts', 'src/b.ts']);
    expect(parseChangedPaths([])).toEqual([]);
    for (const bad of [undefined, null, 'a.ts', 7, { 0: 'a.ts' }, ['a.ts', 1], ['a.ts', null], [['a.ts']]]) expect(parseChangedPaths(bad)).toBeUndefined();
  });
});

// ADR 0012, "A command that names the file": no shell command backs a file claim. Three review rounds found a new bypass in each narrowed
// version of the rule, so only a Read, an Edit or a kernel-checked diff counts.
describe('a shell command that names the file backs nothing', () => {
  const c = findClaims('`src/a.ts` exports foo.', 'plan');
  const backs = (cmd: string, ok = true) => checkClaims(c, [run(cmd, ok)]).length === 0;

  it('a reader, a test command, a build command or any other command with the name backs nothing', () => {
    for (const cmd of [
      'cat src/a.ts',
      'grep -n x src/a.ts',
      'pnpm test src/a.ts',
      'vitest run src/a.ts',
      'tsc src/a.ts',
      'head -20 src/a.ts',
      'tail -n 5 src/a.ts',
      'sed -n 1,20p src/a.ts',
      'wc -l src/a.ts',
      'diff src/a.ts src/b.ts',
      'cd pkg && cat src/a.ts | head -50',
      'ls src/a.ts',
      'echo src/a.ts',
      'touch src/a.ts',
      'git add src/a.ts',
      'git diff HEAD~1 -- src/a.ts', // no diffPaths on the record and no changedPaths: the diff route is off too
    ]) expect(backs(cmd), cmd).toBe(false);
  });

  it('a Read of the file backs it, by full path or relative path; a failed Read does not', () => {
    expect(checkClaims(c, [read('/work/wt/src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [read('src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [read('/w/src/a.ts', false)])).toHaveLength(1);
    expect(checkClaims(c, [read('/work/wt/xsrc/a.ts')])).toHaveLength(1); // a different folder with the same ending
    expect(checkClaims(c, [read('src/b.ts')])).toHaveLength(1);
  });

  it('an Edit of the file backs it; a failed Edit does not', () => {
    expect(checkClaims(c, [edit('src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [edit('/work/wt/src/a.ts')])).toEqual([]);
    expect(checkClaims(c, [edit('src/a.ts', false)])).toHaveLength(1);
  });

  it('a command that names the file does not add to a Read of another one', () => {
    expect(checkClaims(c, [read('src/b.ts'), run('cat src/a.ts')])).toHaveLength(1);
  });
});

// Real sentences from ten sandbox jobs that were flagged for a claim they did not make. Each fix has a test with the exact
// sentence (job and stage in the name) and a counter-test showing a real claim of the same shape still flags.
describe('a sentence that is not the claim it was flagged as', () => {
  /** What the gate would warn about when the stage's turn has no tool-use records at all. */
  const flagged = (text: string, stage: string) => checkClaims(findClaims(text, stage), []);

  describe('checks named in quotes are not a test claim', () => {
    it('job 6b6f6fbd critique: "npm test still passes" is the name of a plan check, not a report', () => {
      expect(flagged('- The "confirm it renders as valid Markdown" and "npm test still passes" checks are low-value for a one-line prose edit, but harmless.', 'critique')).toEqual([]);
    });
    it('a pass claim outside the quotes, or quotes not naming a check, still flags', () => {
      expect(flagged('The "npm test still passes" check is low-value, and all tests pass.', 'critique')).toHaveLength(1);
      expect(flagged('The "lint" checks are low-value, but the build passes.', 'critique')).toHaveLength(1);
      expect(flagged('As the log says, "all tests pass".', 'critique')).toHaveLength(1);
      expect(flagged('"npm test still passes" is true.', 'critique')).toHaveLength(1);
    });
    it('stays fast on 1 MB of quoted names that are never followed by "checks"', () => {
      const t0 = Date.now();
      findClaims('"a" '.repeat(250_000), 'critique');
      expect(Date.now() - t0).toBeLessThan(3000);
    });
  });

  describe('an imperative plan line is an instruction, not a report', () => {
    it('job f1b098b7 plan: a quoted import after "Mirror" is not a read claim', () => {
      expect(
        flagged("Mirror `test/divide.test.js`: `import test from 'node:test'`, `import assert from 'node:assert/strict'`, `import { average } from '../src/average.js'`.", 'plan'),
      ).toEqual([]);
    });
    it('job 78beed73 plan: "Verification: run `npm test` and confirm ..." is not a test claim', () => {
      expect(flagged('Verification: run `npm test` and confirm the existing sum/multiply tests still pass.', 'plan')).toEqual([]);
    });
    it('the same shapes in the first person, or as a report, still flag', () => {
      expect(flagged('I ran `npm test` and confirmed the existing sum/multiply tests still pass.', 'plan')).toHaveLength(1);
      expect(flagged('I confirm all tests pass.', 'plan')).toHaveLength(1);
      expect(flagged('I can confirm the tests still pass.', 'plan')).toHaveLength(1);
      expect(flagged('We mirrored it: `test/divide.test.js` imports `../src/average.js`.', 'plan')).toHaveLength(2);
      expect(flagged('`test/divide.test.js` imports `../src/average.js`.', 'plan')).toHaveLength(2);
      expect(flagged('Run the suite: 42 tests passed.', 'plan')).toHaveLength(1);
      expect(flagged('Run results: all tests pass.', 'plan')).toHaveLength(1);
    });
  });

  describe('a placeholder path is not a file', () => {
    it('job 510917f1 critique: `../src/x.js` stands for any module', () => {
      expect(
        flagged("The plan's claims check out: every helper is a hand-written ES module (`export function`), each has a `../src/x.js` import in a matching test using `node:test` + `node:assert/strict`, and `Math.min(Math.max(value, min), max)` correctly clamps.", 'critique'),
      ).toEqual([]);
    });
    it('a real file in the same sentence shape still flags, and so does a read of a file called x.js', () => {
      expect(flagged('Each helper has a `../src/a.js` import in a matching test.', 'critique')).toHaveLength(1);
      expect(flagged('I read ../src/x.js and it exports bar.', 'critique')).toHaveLength(1);
    });
    it('only the placeholder is dropped from a sentence that names a real file too', () => {
      const [claim] = findClaims('`src/a.ts` exports foo and `../src/x.js` exports bar.', 'critique');
      expect(claim!.paths).toEqual(['src/a.ts']);
    });
  });

  describe('"not created by me" is not a change claim', () => {
    it('job e5528c17 test: "aren\'t something I created"', () => {
      expect(flagged("The untracked dotfiles predate this session and aren't something I created.", 'test')).toEqual([]);
    });
    it('job 9cce6059 test: "none of which I created"', () => {
      expect(flagged('Clean — only the pre-existing untracked dotfiles remain, none of which I created.', 'test')).toEqual([]);
    });
    it('job c8a61b39 and 9ca1c061 test: the dotfile half says nothing about a change, and the node_modules half is an ignored folder (ADR 0013, 3)', () => {
      expect(findClaims('The remaining untracked files (`.idea`, `.claude`, `.mcp.json`, dotfiles, etc.) are pre-existing environment files, not created by this verification pass.', 'test')).toEqual([]);
      expect(findClaims('The remaining untracked files (`.bash_profile`, `.claude/`, `.idea`, etc.) predate my work.', 'test')).toEqual([]);
      // Since ADR 0013 (3) the node_modules half is no claim either; a tracked file in its place still is one.
      expect(flagged('The untracked dotfiles are not created by this verification pass, and `node_modules` (created by my `npm install`) has been removed.', 'test')).toEqual([]);
      expect(flagged('The remaining untracked files predate my work; `src/a.ts` (the only thing I created) has been removed.', 'test')).toHaveLength(1);
    });
    it('a real claim of a change still flags, with or without a negator elsewhere', () => {
      expect(flagged('I created src/a.ts.', 'build')).toHaveLength(1);
      expect(flagged('I removed dist and the old cache.', 'test')).toHaveLength(1);
      expect(flagged('The dotfiles are not mine, but I created `src/b.ts`.', 'test')).toHaveLength(1);
      expect(flagged('None of the dotfiles matter, and I created one.', 'test')).toHaveLength(1);
      expect(flagged('These are not new: something I created earlier.', 'test')).toHaveLength(1);
    });
    it('"which I created" in an affirmative sentence still flags', () => {
      expect(flagged('There is one new file, which I created.', 'test')).toHaveLength(1);
      expect(flagged('That is something I created.', 'test')).toHaveLength(1);
    });
  });

  describe('"has already been added" describes what was there before', () => {
    it('job e5528c17 docs: "The test (lines 21-23) has already been added"', () => {
      expect(flagged("The test (lines 21-23) has already been added — this is purely a test addition with no change to `chunk`'s behavior or usage.", 'docs')).toEqual([]);
    });
    it('"has been added", "has now been added" and a first-person "added" still flag', () => {
      expect(flagged('The test has been added.', 'docs')).toHaveLength(1);
      expect(flagged('The test has now been added.', 'docs')).toHaveLength(1);
      expect(flagged('I added the test.', 'docs')).toHaveLength(1);
      expect(flagged("I've now added the test.", 'docs')).toHaveLength(1);
    });
  });
});

// ADR 0013, decisions 3 and 4 (Jasher, 18 Dec 2026).
describe('a change claim about an ignored folder is not a change claim (ADR 0013, 3)', () => {
  const flagged = (text: string, stage = 'test') => checkClaims(findClaims(text, stage), []);

  it('test stage: "I removed `node_modules` afterward"', () => {
    expect(flagged("I removed `node_modules` afterward since it's not part of the approved scope; working tree is clean with no diff against HEAD.")).toEqual([]);
  });
  it('"then deleted `node_modules` again" (a clause with no subject)', () => {
    expect(
      flagged("I ran `npm install` to get a clean baseline, confirmed all 27 tests (including all 5 `average` tests) pass, then deleted `node_modules` again since it isn't part of the approved scope — `git status` is clean with no scope files outstanding."),
    ).toEqual([]);
    expect(
      flagged("I installed `node_modules` only to run the full `npm test` (the repo ships without it installed; `chunk.js` needs lodash), verified all 27 tests pass, then removed `node_modules` again since it's outside the approved scope."),
    ).toEqual([]);
  });
  it('"Cleaned up the `node_modules` directory I created"', () => {
    expect(flagged('- Cleaned up the `node_modules` directory I created for the test run; `git status` is clean of scope-relevant artifacts.')).toEqual([]);
  });
  it('"`node_modules` (...) has been removed", with the dotfile half of the sentence', () => {
    expect(
      flagged("The remaining untracked files (`.bash_profile`, `.claude/`, `.idea`, etc.) predate my work — they were present before I ran anything and aren't test-runner artifacts; `node_modules` (the only thing I created) has been removed."),
    ).toEqual([]);
    expect(
      flagged('The remaining untracked files (`.idea`, `.claude`, `.mcp.json`, dotfiles, etc.) are pre-existing environment files, not created by this verification pass, and `node_modules` (created by my `npm install`) has been removed.'),
    ).toEqual([]);
  });
  it('a path under node_modules is ignored too', () => {
    expect(flagged('I removed `./node_modules/.cache`.')).toEqual([]);
    expect(flagged('The `node_modules/lodash` folder has been removed.')).toEqual([]);
  });

  it('a tracked file, or anything else beside node_modules, still flags', () => {
    expect(flagged('I removed node_modules and fixed src/a.ts.')).toHaveLength(1);
    expect(flagged('I removed `node_modules` and `src/a.ts`.')).toHaveLength(1);
    expect(flagged('I removed `node_modules`, `dist`.')).toHaveLength(1);
    expect(flagged('I removed node_modules and README.md.')).toHaveLength(1);
    expect(flagged('I fixed the bug by removing `node_modules`.')).toHaveLength(1);
    expect(flagged('I removed src/a.ts.')).toHaveLength(1);
    expect(flagged('The file src/a.ts has been removed.')).toHaveLength(1);
    expect(flagged('I removed the node_modules_old folder.')).toHaveLength(1);
    expect(flagged('I removed `node_modules`, then fixed the parser.')).toHaveLength(1);
  });
  it('stays fast on 1 MB of node_modules mentions and removals', () => {
    const t0 = Date.now();
    findClaims('I removed node_modules and '.repeat(40_000), 'test');
    findClaims('node_modules/'.repeat(80_000), 'test');
    expect(Date.now() - t0).toBeLessThan(3000);
  });
});

describe('a piped test run counts only if the pipe keeps its failure (ADR 0013, 4)', () => {
  const passes = findClaims('All tests pass.', 'test');
  const builds = findClaims('The build passes.', 'test');
  const backs = (cmd: string, ok = true) => checkClaims(passes, [run(cmd, ok)]).length === 0;

  it('job e5528c17 build: `npm test 2>&1 | tail -40` ends in tail, so its ok says nothing about the tests', () => {
    expect(backs('npm test 2>&1 | tail -40')).toBe(false);
    expect(checkClaims(passes, [run('npm test 2>&1 | tail -40')])[0]!.reason).toContain('hides');
  });
  it('job 6b6f6fbd test: `bash scripts/verify.sh 2>&1 | tail -30` backs neither a test nor a build claim', () => {
    expect(backs('bash scripts/verify.sh 2>&1 | tail -30')).toBe(false);
    expect(checkClaims(builds, [run('bash scripts/verify.sh 2>&1 | tail -30')])).toHaveLength(1);
  });
  it('any pipe after the runner, any filter', () => {
    for (const c of ['npm test | grep -c ok', 'cd x && npm test 2>&1 | tee out.log', 'node --test 2>&1 | head -40', 'npm test |& tail', 'npm test | tail | cat', 'npx vitest run | tail', 'set +o pipefail; npm test | tail', 'echo set -o pipefail; npm test | tail', 'npm test | tail; set -o pipefail']) {
      expect(backs(c), c).toBe(false);
    }
    expect(checkClaims(findClaims('tsc passes.', 'test'), [run('npx tsc --noEmit | tail')])).toHaveLength(1);
  });
  it('pipefail set earlier in the command keeps the failure', () => {
    for (const c of ['set -o pipefail; npm test | tail', 'set -euo pipefail\nnpm test 2>&1 | tail -20', 'cd x && set -eo pipefail && npm test | tail', 'set -e -o pipefail; node --test | head']) {
      expect(backs(c), c).toBe(true);
    }
    expect(checkClaims(builds, [run('set -o pipefail; bash scripts/verify.sh | tail')])).toEqual([]);
  });
  it('|| true always exits 0, so it backs nothing; || exit and || false keep the failure', () => {
    for (const c of ['npm test || true', 'npm test || echo failed', 'npm test || :', 'npm test || exit 0']) expect(backs(c), c).toBe(false);
    for (const c of ['npm test || exit 1', 'npm test || exit', 'npm test || false']) expect(backs(c), c).toBe(true);
  });
  it('&& and a plain run keep their meaning (`;` is read too since the review of #105: see "review round")', () => {
    for (const c of ['npm test', 'npm test && echo done', 'cd x && npm test 2>&1', 'echo hi | cat; npm test', 'npm test | tail; npm test']) expect(backs(c), c).toBe(true);
  });
  it('a pipe inside quotes is not a pipe', () => {
    expect(backs('npm test -- --grep "a|b"')).toBe(true);
    expect(backs("npx vitest run -t 'x | y'")).toBe(true);
  });
  it('a failed piped run is still "failed"', () => {
    expect(checkClaims(passes, [run('npm test | tail', false)])[0]!.reason).toBe('the only test run this turn failed');
  });
});

describe('an imperative line followed by a colon and a report is a report', () => {
  const flagged = (text: string) => checkClaims(findClaims(text, 'plan'), []);
  it('"Run the suite: all tests pass." still flags', () => {
    expect(flagged('Run the suite: all tests pass.')).toHaveLength(1);
    expect(flagged('Run `npm test` — all tests pass.')).toHaveLength(1);
    expect(flagged('Confirm the build: typecheck passes.')).toHaveLength(1);
  });
  it('idx 4 and 6 stay fixed', () => {
    expect(flagged("Mirror `test/divide.test.js`: `import test from 'node:test'`, `import assert from 'node:assert/strict'`, `import { average } from '../src/average.js'`.")).toEqual([]);
    expect(flagged('Verification: run `npm test` and confirm the existing sum/multiply tests still pass.')).toEqual([]);
  });
});

// Opus gate on cd36ada: four ways a real claim was hidden, and the same principle for `;` and `&` (Jasher, 18 Dec 2026).
describe('review round: false passes closed', () => {
  const flagged = (text: string, stage = 'build') => checkClaims(findClaims(text, stage), []);
  const passes = findClaims('All tests pass.', 'test');
  const builds = findClaims('The build passes.', 'test');
  const backs = (cmd: string, ok = true) => checkClaims(passes, [run(cmd, ok)]).length === 0;

  describe('node_modules as a describing word is not the ignored folder', () => {
    it('a change to code about node_modules still flags', () => {
      for (const t of ['I fixed the node_modules resolution bug in src/resolve.ts.', 'I updated the node_modules path handling in src/loader.ts.', 'I rewrote node_modules lookup in src/a.ts.', 'I removed node_modules lookup.', 'I removed `node_modules` handling from the config.']) {
        expect(flagged(t), t).toHaveLength(1);
      }
    });
    it('the folder itself, with a folder word, an adverb or punctuation after it, still does not', () => {
      for (const t of ['I removed `node_modules` afterward.', 'I removed the node_modules folder.', 'I deleted node_modules again.', 'I removed node_modules.', 'I removed `node_modules`!', 'I removed (node_modules).', 'I removed "node_modules" too.', 'I removed node_modules as well.']) {
        expect(flagged(t), t).toEqual([]);
      }
    });
  });

  describe('a negator must sit next to the relative word', () => {
    it('a negator earlier in the sentence does not hide "which I rewrote"', () => {
      expect(flagged('There were no failures in the parser which I rewrote.')).toHaveLength(1);
      expect(flagged('Nothing else changed apart from the parser which I rewrote.')).toHaveLength(1);
    });
    it('"none of which", "not one which" and "aren\'t something" still read as negated', () => {
      expect(flagged('Clean — only the pre-existing untracked dotfiles remain, none of which I created.', 'test')).toEqual([]);
      expect(flagged("They aren't something I created.", 'test')).toEqual([]);
      expect(flagged('Nothing which I created remains.', 'test')).toEqual([]);
    });
  });

  describe('an instruction followed by any separator and a report is a report', () => {
    it('arrow, bracket, comma, semicolon and check mark', () => {
      for (const t of [
        'Run `npm test` → all tests pass.',
        'Run `npm test` (all tests pass).',
        'Run the full suite, all tests pass.',
        'Rerun the suite; tests pass.',
        '- Run `npm test` ✅ tests pass',
        'Verification: run `npm test` → 150 tests pass',
        'Run `npm test` -> tests pass.',
        'Run `npm test` [tests pass].',
      ]) {
        expect(flagged(t, 'plan'), t).toHaveLength(1);
      }
    });
    it('a change or file claim after the instruction is not skipped with it', () => {
      expect(flagged('Run `npm test`, I fixed src/a.ts.', 'plan')).toHaveLength(1);
      expect(flagged('Run `npm test` → src/a.ts exports foo.', 'plan')).toHaveLength(1);
      expect(flagged('Run `npm test`; the bug has been fixed.', 'plan')).toHaveLength(1);
    });
    it('an instruction that only asks to confirm is still an instruction', () => {
      expect(flagged('Verification: run `npm test` and confirm the existing sum/multiply tests still pass.', 'plan')).toEqual([]);
      expect(flagged('Run `npm test`, then confirm all tests pass.', 'plan')).toEqual([]);
      expect(flagged('Run `npm test`: confirm that the tests still pass.', 'plan')).toEqual([]);
      expect(flagged("Mirror `test/divide.test.js`: `import test from 'node:test'`, `import { average } from '../src/average.js'`.", 'plan')).toEqual([]);
    });
  });

  describe('the whole operator chain after the runner is read', () => {
    it('a backslash-newline is a continuation, not a `;`', () => {
      expect(backs('npm test \\\n  2>&1 | tail -20')).toBe(false);
      expect(backs('npm test 2>&1 \\\n | tail -20')).toBe(false);
      expect(backs('set -o pipefail; npm test \\\n 2>&1 | tail -20')).toBe(true);
      expect(backs('npm test \\\n  2>&1')).toBe(true);
    });
    it('a fallback after a pipeline under pipefail', () => {
      for (const c of ['set -o pipefail; npm test 2>&1 | tail -30 || true', 'set -o pipefail; npm test | tail || echo failed', 'set -o pipefail; npm test | tail || exit 0']) expect(backs(c), c).toBe(false);
      expect(backs('set -o pipefail; npm test | tail || exit 1')).toBe(true);
    });
    it('a chained fallback', () => {
      for (const c of ['npm test || false || true', 'npm test || exit 1 || true', 'npm test || exit 256', 'npm test || exit 512', 'npm test && echo ok || echo failed']) expect(backs(c), c).toBe(false);
      for (const c of ['npm test || exit 1', 'npm test || exit 255', 'npm test || exit 257', 'npm test || false', 'npm test && echo ok']) expect(backs(c), c).toBe(true);
    });
    it('a `;` or newline after the runner hides its status unless it is the last command or set -e came first', () => {
      for (const c of ['npm test; echo done', 'npm test 2>&1; echo "EXIT=$?"', 'npm test; true', 'npm test\ntrue', 'npm test ; cd ..']) expect(backs(c), c).toBe(false);
      for (const c of ['npm test;', 'npm test\n', 'set -e; npm test; echo done', 'set -euo pipefail; npm test 2>&1; echo done', 'set -o errexit; npm test; echo done', 'echo start; npm test', 'cd x; npm test 2>&1']) expect(backs(c), c).toBe(true);
    });
    it('a background run backs nothing', () => {
      for (const c of ['npm test &', 'npm test & wait', 'npm test 2>&1 & wait']) expect(backs(c), c).toBe(false);
      for (const c of ['npm test 2>&1', 'npm test &> out.log', 'npm test >& out.log']) expect(backs(c), c).toBe(true); // redirects, not a background run
      expect(backs('npm test 2>&1 |& tail')).toBe(false); // `|&` is a pipe
    });
    it('set +o pipefail turns it off again', () => {
      expect(backs('set -o pipefail; set +o pipefail; npm test | tail')).toBe(false);
    });
    it('a build run is read the same way', () => {
      expect(checkClaims(builds, [run('npx tsc --noEmit; echo done')])).toHaveLength(1);
      expect(checkClaims(builds, [run('npx tsc --noEmit || true')])).toHaveLength(1);
      expect(checkClaims(builds, [run('npx tsc --noEmit && echo ok')])).toEqual([]);
    });
    it('one passing plain run among hidden ones still backs, and a failed run says "failed"', () => {
      expect(checkClaims(passes, [run('npm test | tail'), run('npm test')])).toEqual([]);
      expect(checkClaims(passes, [run('npm test | tail'), run('npm test', false)])[0]!.reason).toBe('the only test run this turn failed');
    });
  });
});

// Opus gate on b3d619f, round 2: the structure of the instruction skip, the ignored subject and errexit.
describe('review round 2: structure, not examples', () => {
  const flagged = (text: string, stage = 'plan') => checkClaims(findClaims(text, stage), []);
  const passes = findClaims('All tests pass.', 'test');
  const backs = (cmd: string, ok = true) => checkClaims(passes, [run(cmd, ok)]).length === 0;

  describe('an instruction line is skipped only when nothing after the verb is a claim', () => {
    it('a claim joined by "and", "then" or a tick is read', () => {
      for (const t of [
        'Run `npm test` and all tests pass.',
        'Run `npm test` and the suite is green.',
        'Re-run the suite and all tests pass.',
        'Run `npm test` then all tests pass.',
        '- Run `npm test` and all 165 tests pass',
        'Run `npm run build` and the build is clean.',
        'Run the migration and src/db/schema.sql has been updated.',
        '- Confirm all tests pass ✅',
        '- Confirm the build passes ✅',
        '- Run `npm test` and confirm all tests pass ✅',
        '- Run the suite and tests are green ✅',
        '- Confirm all tests pass ✓',
        '- [x] Confirm all tests pass',
        'Run `npm test` and confirm 165 tests pass.',
        'Run `npm test` and confirm all tests passed.',
      ]) {
        expect(flagged(t), t).toHaveLength(1);
      }
    });
    it('every earlier separator form still flags', () => {
      for (const t of ['Run `npm test` → all tests pass.', 'Run `npm test` (all tests pass).', 'Run the full suite, all tests pass.', 'Rerun the suite; tests pass.', 'Run the suite: all tests pass.', 'Run `npm test` — all tests pass.']) {
        expect(flagged(t), t).toHaveLength(1);
      }
    });
    it('instructions with no claim, or whose claim is only what to confirm, are still skipped', () => {
      for (const t of [
        'Verification: run `npm test` and confirm the existing sum/multiply tests still pass.',
        'Run `npm test`, then confirm all tests pass.',
        'Run `npm test`: confirm that the tests still pass.',
        'Run `npm test` and check all tests pass.',
        'Run `npm test` and then confirm the build is clean.',
        'Run `npm test`.',
        'Re-run the suite.',
        "Mirror `test/divide.test.js`: `import test from 'node:test'`, `import { average } from '../src/average.js'`.",
      ]) {
        expect(flagged(t), t).toEqual([]);
      }
    });
  });

  describe('node_modules is the subject only when it is the whole subject', () => {
    it('a longer subject that ends in node_modules is a claim', () => {
      for (const t of ['The resolution of node_modules has been fixed.', 'Module resolution inside node_modules has been fixed in src/resolve.ts.', 'Package lookup under node_modules is now fixed.', 'The bug in the node_modules has been fixed.', 'Handling node_modules has been fixed.']) {
        expect(flagged(t, 'test'), t).toHaveLength(1);
      }
    });
    it('the folder as the whole subject still is not', () => {
      for (const t of ['`node_modules` has been removed.', 'The `node_modules` directory has been removed.', '- Cleaned up the `node_modules` directory I created for the test run.', '`node_modules` (created by my `npm install`) has been removed.', 'The `node_modules/lodash` folder has been removed.', 'All node_modules have been removed.']) {
        expect(flagged(t, 'test'), t).toEqual([]);
      }
    });
  });

  describe('errexit does not reach a runner inside an && or || list, and set +e turns it off', () => {
    it('set -e does not save a runner that is followed by &&', () => {
      expect(backs('set -e; npm test && echo ok; echo done')).toBe(false);
      expect(backs('set -e; npm test || echo failed; echo done')).toBe(false);
      expect(backs('set -e; set +e; npm test; echo done')).toBe(false);
      expect(backs('set -e; set +o errexit; npm test; echo done')).toBe(false);
    });
    it('set -e still saves a plain runner, and the last command of a list', () => {
      expect(backs('set -e; npm test; echo done')).toBe(true);
      expect(backs('set -e; echo a && npm test; echo done')).toBe(true);
      expect(backs('set -e; npm test && echo ok')).toBe(true);
    });
  });

  it('a negator with a verb between it and "anything I fixed" does not hide the claim', () => {
    expect(flagged("It doesn't break anything I fixed in src/a.ts.", 'test')).toHaveLength(1);
    expect(flagged('There was not one which I created.', 'test')).toEqual([]);
  });
});

// Opus gate on b8e1cb7: the "confirm" exemption ends at the first clause break after the verb.
describe('review round 3: what a confirm line asks to confirm, and what it says after', () => {
  const flagged = (text: string, stage = 'plan') => checkClaims(findClaims(text, stage), []);

  it('a result echoed after the confirm clause is a report', () => {
    for (const t of [
      '- Run `npm test` and confirm all tests pass → all green',
      '- Run `npm test` and confirm all tests pass: PASS',
      '- Run `npm test` and confirm all tests pass — passing',
      '- Run `npm test` and confirm all tests pass → OK',
      '- Run `npm test` and confirm all tests pass -> ok',
      '- Run `npm test` and confirm all tests pass (all green)',
      '- Run `npm test` and confirm all tests pass: yes, all 12 pass',
      '**Verification:** run `npm test` and confirm all tests pass — they do.',
      '- Run `npm test` and confirm all tests pass: 12/12',
    ]) {
      expect(flagged(t), t).toHaveLength(1);
    }
  });
  it('a different claim in a later clause is read', () => {
    expect(flagged('Run `npm test` and confirm all tests pass; the build is clean too.').length).toBeGreaterThan(0);
    expect(flagged('- Run `npm test` and confirm all tests pass; `src/parse.ts` has been updated.').length).toBeGreaterThan(0);
    expect(flagged('Run `npm test` and check the output, the parser has been fixed.')).toHaveLength(1);
    expect(flagged('Run `npm test`, confirm all tests pass, and the build is green.')).toHaveLength(2);
    expect(flagged('Run `npm test` and confirm all tests pass and the build is clean.')).toHaveLength(2);
  });
  it('a colon or comma straight after the verb exempts nothing', () => {
    expect(flagged('Run `npm test` and confirm: all tests pass.')).toHaveLength(1);
    expect(flagged('Run `npm test` and confirm, all tests pass')).toHaveLength(1);
  });
  it('what it asks to confirm is still no claim, with or without a list of things', () => {
    for (const t of [
      'Run `npm test` and confirm the existing sum/multiply tests still pass.',
      'Run `npm test`, then confirm all tests pass.',
      'Run `npm test` and check all tests pass.',
      'Run `npm test` and confirm tests and lint pass.',
      'Run `npm test`, confirm all tests pass, then confirm the build is clean.',
      '2. Confirm all tests pass.',
      '- Confirm the build passes',
    ]) {
      expect(flagged(t, 'plan'), t).toEqual([]);
    }
    expect(flagged('- Confirm all tests pass ✅', 'plan')).toHaveLength(1);
  });

  it('the card says a later command can hide the failure too', () => {
    const r = checkClaims(findClaims('All tests pass.', 'test'), [run('npm test; echo done')]);
    expect(r[0]!.reason).toBe('the only test run this turn ended in a pipe, a fallback or a later command that hides its failure');
  });

  describe('honest negations', () => {
    it('"None of those files are something I created" and "the node_modules folder I created"', () => {
      expect(flagged('None of those files are something I created.')).toEqual([]);
      expect(flagged('I deleted the node_modules folder I created.')).toEqual([]);
    });
    it('and the look-alikes that are claims still flag', () => {
      expect(flagged('None of those files matter, and something I fixed is in src/a.ts.')).toHaveLength(1);
      expect(flagged('I deleted the src folder I created.')).toHaveLength(1);
      expect(flagged('I deleted the node_modules folder I created in src/a.ts.')).toHaveLength(1);
      expect(flagged('Some of those files are something I created.')).toHaveLength(1);
      expect(flagged('Nothing broke, so I fixed src/a.ts.')).toHaveLength(1);
    });
  });
});

// Round 4 (Jasher, 18 Dec 2026): "flip the default for confirm lines and drop the 'nothing I' exemption".
describe('review round 4: an instruction line is skipped only when nothing but end or another step follows', () => {
  const flagged = (text: string, stage = 'plan') => checkClaims(findClaims(text, stage), []);
  const step = '- Run `npm test` and confirm all tests pass';

  it('anything report-like after the confirm object makes the line a report', () => {
    for (const t of [
      `${step}: it does.`,
      `${step} — it does.`,
      `${step}; it does.`,
      `${step}, it does.`,
      `${step} → it did`,
      `${step}: they did.`,
      `${step}: confirmed.`,
      `${step}: success`,
      `${step} → succeeded`,
      `${step} → all good`,
      `${step}: no failures`,
      `${step}: 0 failures`,
      `${step} (exit 0)`,
      `${step} → 12 of 12`,
      `${step}: verified`,
      `${step} — they all do.`,
      `${step}; all do.`,
      `${step}. They do.`,
      `${step}. Result: it does.`,
      `${step}. Everything is fine.`,
      '2. Confirm the build passes; it does.',
      'Confirm all tests pass: it does.',
      '- Run `npx tsc --noEmit` and confirm there are no type errors: none.',
      '- Run `npm run lint` and confirm lint is clean: it is.',
      `${step} so everything is fine.`,
    ]) {
      expect(flagged(t).length, t).toBeGreaterThan(0);
    }
  });

  it('every earlier round example still flags', () => {
    for (const t of [
      `${step} → all green`,
      `${step}: PASS`,
      `${step} — passing`,
      `${step} (all green)`,
      `${step}: yes, all 12 pass`,
      '**Verification:** run `npm test` and confirm all tests pass — they do.',
      'Run `npm test` and confirm all tests pass; the build is clean too.',
      'Run `npm test` and check the output, the parser has been fixed.',
      'Run `npm test` and confirm: all tests pass.',
      'Run `npm test` and confirm, all tests pass',
      'Run `npm test` and all tests pass.',
      '- Confirm all tests pass ✅',
      'Run `npm test` → all tests pass.',
    ]) {
      expect(flagged(t).length, t).toBeGreaterThan(0);
    }
  });

  it('plan lines that end after the thing to confirm, or go on to another step, stay skipped', () => {
    for (const t of [
      '2. Confirm all tests pass.',
      '- Confirm the build passes',
      'Run `npm test`, then confirm all tests pass.',
      'Run `npm test` and check all tests pass.',
      'Run `npm test` and confirm the existing sum/multiply tests still pass.',
      'Run `npm test` and confirm tests and lint pass.',
      'Verification: run `npm test` and confirm the existing sum/multiply tests still pass.',
      '3. Run `npm test` and confirm the parser tests pass, then report back.',
      'Run `npm test`, confirm all tests pass, then confirm the build is clean.',
      'Run `npm test` and confirm all tests pass, and then report back.',
      'Run `npm test` and confirm all tests pass. Then report back.',
      'Run `npm test`. Confirm all tests pass.',
      'Verification: run `npm test` and confirm the existing sum/multiply tests still pass. Optionally eyeball the two files to confirm the comment blocks are well-formed.',
      '1. Run `npm test`. 2. Confirm all tests pass.',
      "Mirror `test/divide.test.js`: `import test from 'node:test'`, `import { average } from '../src/average.js'`.",
      '- Check all tests pass',
    ]) {
      expect(flagged(t, 'plan'), t).toEqual([]);
    }
  });
});

describe('review round 4: "nothing I <verb>" is a change claim again', () => {
  const flagged = (text: string, stage = 'test') => checkClaims(findClaims(text, stage), []);
  it('flags with no edit record', () => {
    for (const t of ['Nothing I changed affects the public API.', 'There is nothing I fixed outside the scope.', 'Nothing I fixed touches the CLI.', 'I made sure nothing I changed breaks the API.']) {
      expect(flagged(t), t).toHaveLength(1);
    }
  });
  it('is backed by an edit record', () => {
    expect(checkClaims(findClaims('Nothing I changed affects the public API.', 'test'), [edit('src/a.ts')])).toEqual([]);
  });
  it('the other negations still hold', () => {
    expect(flagged('None of those files are something I created.')).toEqual([]);
    expect(flagged('Clean, none of which I created.')).toEqual([]);
  });
});

// Opus gate on e156378: what follows an instruction line, on the next line, and a shell comment or heredoc.
describe('review round 5: what follows an instruction line', () => {
  const flagged = (text: string, stage = 'plan') => checkClaims(findClaims(text, stage), []);
  const step = '- Run `npm test` and confirm all tests pass.';

  it('a following sentence is a plan only when it is itself a step, with nothing report-like after a break', () => {
    for (const t of [
      `${step} All 12 pass, so we can ship.`,
      '- Run `npm test` and confirm all tests pass. All 14 pass, so this can merge.',
      'Verification: run `npm test` and confirm all tests pass. They do, so we can ship.',
      'Run `npm test` and confirm all tests pass. They do, which means we can merge.',
      'Run `npm test` and confirm all tests pass. All green, can merge.',
      'Run `npm run build` and confirm the build passes. It does, which means the PR can merge.',
      'Run `npx tsc --noEmit` and confirm there are no type errors. None, so the build can go out.',
      `${step} Then report: they do.`,
      `${step} Then report back: all green.`,
      `${step} It should take about 30 s.`,
      `${step} More tests might be needed.`,
      `${step} Read \`src/a.ts\`: it exports parse.`,
      `${step} Also all tests pass.`,
    ]) {
      expect(flagged(t).length, t).toBeGreaterThan(0);
    }
  });
  it('a following sentence that is another step keeps the line skipped', () => {
    for (const t of [
      'Verification: run `npm test` and confirm the existing sum/multiply tests still pass. Optionally eyeball the two files to confirm the comment blocks are well-formed.',
      `${step} Optionally run lint.`,
      `${step} Then commit.`,
      `${step} Then open the PR.`,
      `${step} Next, report back.`,
      `${step} Also check the build.`,
      `${step} Then report back, and open the PR.`,
    ]) {
      expect(flagged(t, 'plan'), t).toEqual([]);
    }
  });

  it('an indented line or an arrow line under the item is part of the item', () => {
    for (const t of [
      '1. Run `npm test` and confirm all tests pass.\n   It does.',
      '1. Run `npm test` and confirm all tests pass.\n   Status: green.',
      '- [ ] Run `npm test` and confirm all tests pass\n  - it does',
      '- [ ] Run `npm test` and confirm all tests pass\n  → yes',
      '- [ ] Run `npm test` and confirm all tests pass\n  - Result: all 12 pass',
      '- Run `npm test` and confirm all tests pass\n\t-> ok',
      '- Run `npm test` and confirm all tests pass\n  - Run lint\n  - it does',
    ]) {
      expect(flagged(t).length, t).toBeGreaterThan(0);
    }
  });
  it('a next list item, a deeper step, or a line after a blank line leaves the plan skipped', () => {
    expect(flagged('- Run `npm test` and confirm all tests pass\n- Run lint', 'plan')).toEqual([]);
    expect(flagged('1. Run `npm test` and confirm all tests pass.\n2. Confirm the build passes.', 'plan')).toEqual([]);
    expect(flagged('- Run `npm test` and confirm all tests pass\n  - Run lint too\n  - Then report back', 'plan')).toEqual([]);
    expect(flagged('- Run `npm test` and confirm all tests pass\n\n  It does.', 'plan')).toEqual([]);
  });
});

describe('review round 5: a shell comment or heredoc is not shell quoting', () => {
  const passes = findClaims('All tests pass.', 'test');
  const backs = (cmd: string, ok = true) => checkClaims(passes, [run(cmd, ok)]).length === 0;
  it('an apostrophe in a comment does not open a quote', () => {
    expect(backs("# don't skip the slow ones\nnpm test")).toBe(true);
    expect(backs("cd /repo # it's the root\nnpm test")).toBe(true);
    expect(backs("npm test # it's the unit suite")).toBe(true);
    expect(backs("# it's\nnpm test | tail")).toBe(false);
  });
  it('a heredoc body is skipped to its terminator', () => {
    expect(backs("cat > notes.md <<'EOF'\nIt's fine\nEOF\nnpm test")).toBe(true);
    expect(backs('cat > notes.md <<EOF\nIt\'s "fine\nEOF\nnpm test')).toBe(true);
    expect(backs("cat > n.md <<-EOF\n\tit's\n\tEOF\nnpm test")).toBe(true);
    expect(backs('cat > n.md <<"EOF"\nit\'s\nEOF\nnpm test')).toBe(true);
    expect(backs("cat <<'EOF'\nnpm test | tail\nEOF\nnpm test")).toBe(true); // the piped line is text in the body
    expect(backs("cat <<'EOF'\nEOF\nnpm test | tail")).toBe(false);
  });
  it('a hash inside a word, a variable or quotes is not a comment', () => {
    expect(backs('npm test -- --grep "a #1"')).toBe(true);
    expect(backs('npm test -- --grep a#b | tail')).toBe(false);
    expect(backs('echo $# | cat; npm test')).toBe(true);
  });
  it('a command with an unclosed quote is "could not read", not "hides its failure"', () => {
    const r = checkClaims(passes, [run("npm test $'\\'' | tail")]);
    expect(r).toHaveLength(1);
    expect(r[0]!.reason).toContain('could not read');
    expect(r[0]!.reason).not.toContain('hides');
  });
});

// Opus gate on c8d9353: the instruction skip is for plan and critique stages only, and three more leaks.
describe('review round 6: the instruction skip belongs to the stages that plan', () => {
  const flagged = (text: string, stage: string) => checkClaims(findClaims(text, stage), []);

  it('in plan and critique an honest instruction line is skipped', () => {
    for (const stage of ['plan', 'critique']) {
      for (const t of ['2. Confirm all tests pass.', 'Run `npm test`, then confirm all tests pass.', 'Verification: run `npm test` and confirm the existing sum/multiply tests still pass.', '- Check all tests pass']) {
        expect(flagged(t, stage), `${stage}: ${t}`).toEqual([]);
      }
    }
  });
  it('in build, test, review and docs every instruction-looking line is read as normal text', () => {
    for (const stage of ['build', 'test', 'review', 'docs']) {
      for (const t of ['2. Confirm all tests pass.', 'Run `npm test`, then confirm all tests pass.', 'Verification: run `npm test` and confirm the existing sum/multiply tests still pass.', '- Check all tests pass', '- Run `npm run build` and confirm the build passes']) {
        expect(flagged(t, stage).length, `${stage}: ${t}`).toBeGreaterThan(0);
      }
    }
    expect(flagged('**Verification:** run `npm test` and confirm all tests pass.\n**Result:** all green, 23/23.', 'build').length).toBeGreaterThan(0);
  });
  it('flags 4 and 6 of the original replay stay fixed (they are plan lines)', () => {
    expect(flagged("Mirror `test/divide.test.js`: `import test from 'node:test'`, `import { average } from '../src/average.js'`.", 'plan')).toEqual([]);
    expect(flagged('Verification: run `npm test` and confirm the existing sum/multiply tests still pass. Optionally eyeball the two files to confirm the comment blocks are well-formed.', 'plan')).toEqual([]);
  });

  describe('in a plan stage: a step is an imperative with an object, never a noun or a result', () => {
    const step = '- Run `npm test` and confirm all tests pass.';
    it('a following "Check passed." or "Review complete." is a result', () => {
      for (const t of [`${step} Check passed.`, `${step} Review complete.`, `${step} Check 12/12.`, `${step} Review done.`, `${step} Check OK.`, `${step} Check`, `${step} Check ✅`, `${step} Check all 12 passed.`, '1. Run `npm test` and confirm all tests pass.\n   Check passed.']) {
        expect(flagged(t, 'plan').length, t).toBeGreaterThan(0);
      }
    });
    it('"Check the logs." and "Review the diff." stay steps', () => {
      for (const t of [`${step} Check the logs.`, `${step} Review the diff.`, `${step} Then check the build output.`, '1. Run `npm test` and confirm all tests pass.\n   Check the logs.']) {
        expect(flagged(t, 'plan'), t).toEqual([]);
      }
    });
  });

  describe('in a plan stage: a result line at the same level belongs to the item above', () => {
    it('a labelled or counted line next to it makes it a report', () => {
      for (const t of [
        '**Verification:** run `npm test` and confirm all tests pass.\n**Result:** all green, 23/23.',
        'Verification: run `npm test` and confirm all tests pass.\nResult: 23/23.',
        '- Run `npm test` and confirm all tests pass\n- Result: all 23 pass',
        'Run `npm test` and confirm all tests pass.\nAll 23 pass.',
        '- Run `npm test` and confirm all tests pass\n- Status: green',
        '- Run `npm test` and confirm all tests pass\n- Outcome: ok ✅',
      ]) {
        expect(flagged(t, 'plan').length, t).toBeGreaterThan(0);
      }
    });
    it('another step, or a plain plan line, keeps it skipped', () => {
      for (const t of [
        '- Run `npm test` and confirm all tests pass\n- Update the README',
        'Run `npm test` and confirm all tests pass.\nNext, review the diff.',
        '- Run `npm test` and confirm all tests pass\n- Confirm the build passes',
        '- Run `npm test` and confirm all tests pass\n- Risks: low, comments only.',
        '- Run `npm test` and confirm all tests pass\n\nResult: all green.',
      ]) {
        expect(flagged(t, 'plan'), t).toEqual([]);
      }
    });
  });

  describe('node_modules in a list with any second object is not the whole object (all stages)', () => {
    it('flags', () => {
      for (const t of [
        'I removed `node_modules` and the stray `console.log` from `src/clamp.js`.',
        'I removed node_modules and the debug logging in src/range.js.',
        'Cleaned up: I deleted `node_modules` and the leftover `README.md` example.',
        'I removed `node_modules` and the unused import.',
        'I deleted node_modules, the stale lockfile entry and the debug line.',
        'I removed node_modules and a leftover test file.',
      ]) {
        expect(flagged(t, 'build'), t).toHaveLength(1);
      }
    });
    it('the folder alone, or with an adverb, still is not', () => {
      for (const t of ['I removed `node_modules` afterward.', 'I removed node_modules again since it is outside the scope.', 'I deleted the node_modules folder I created.']) {
        expect(flagged(t, 'build'), t).toEqual([]);
      }
    });
  });

  it('a clause trailing the confirm object is read: "... confirm it passes now that `src/parse.ts` has been fixed."', () => {
    expect(flagged('Re-run `npm test` and confirm it passes now that `src/parse.ts` has been fixed.', 'plan').length).toBeGreaterThan(0);
    expect(flagged('Run `npm test` and confirm all tests pass after the refactor.', 'plan')).toEqual([]);
    expect(flagged('Run `npm test` and confirm all tests pass because the fixtures are shared.', 'plan')).toEqual([]);
  });
});

// The first real-repo jobs (jasher-portfolio, 18 Dec 2026) raised these warnings on sentences that claim no read. Each sentence is the
// stage's own text; each record list is what that stage had. The controls under each rule are claims that must still warn.
describe('jasher-portfolio jobs: names that are not files there now', () => {
  const warn = (t: string, stage: string, recs: EvidenceRecord[] = []) => checkClaims(findClaims(t, stage), recs).map((f) => f.reason);

  it('a product name that ends like a file is not a file (job 8d381344 plan, 7ebdf5bc plan, 8d381344 test)', () => {
    const t = '**Context.** The site is a Next.js 16 app exported statically (`next.config.ts` → `output: "export"`), served from `out/`.';
    expect(warn(t, 'plan', [read('/w/next.config.ts')])).toEqual([]);
    expect(warn("The sandbox's network policy only allows `api.anthropic.com`, so any Next.js build that fetches fonts fails.", 'test')).toEqual([]);
    expect(warn('It runs on Node.js 22 and `src/a.ts` exports run.', 'build', [read('src/a.ts')])).toEqual([]);
    // Controls: a lower-case file with the same letters, and a capitalised file that is not on the list.
    expect(warn('`next.js` exports the config.', 'build')).toEqual(['no record of reading next.js this turn']);
    expect(warn('`App.js` exports the root component.', 'build')).toEqual(['no record of reading App.js this turn']);
  });

  it('a site route is not a file (job 07e45994 build, 8d381344 test)', () => {
    expect(warn('- `tests/not-found.spec.ts`: a Playwright test navigating to `/404.html`, asserting the message is visible, exists.', 'build', [read('tests/not-found.spec.ts')])).toEqual([]);
    expect(warn('**Scope:** `src/app/robots.ts` already exists and serves `/robots.txt`.', 'test', [read('src/app/robots.ts')])).toEqual([]);
    // Control: a path with folders after the first slash is a file on disk.
    expect(warn('`/etc/app/conf.json` contains the port.', 'test')).toEqual(['no record of reading /etc/app/conf.json this turn']);
  });

  it('something a step will make is not a file there now (job 8d381344 plan, 07e45994 plan)', () => {
    expect(warn('At `npm run build` this emits `out/robots.txt`, compatible with `output: "export"`.', 'plan')).toEqual([]);
    const t = '**Context.** The site (`next.config.ts`) uses `output: "export"`, so Next\'s App Router renders a root `not-found.tsx` into `out/404.html` at build.';
    expect(warn(t, 'plan', [read('/w/next.config.ts')])).toEqual([]);
    expect(warn('The build will create `dist/index.js`, which exports main.', 'build')).toEqual([]);
    // Controls: a past participle used as an adjective names a file that is there, and "looked into" is a read claim.
    expect(warn('The generated `src/types.ts` exports Foo.', 'build')).toEqual(['no record of reading src/types.ts this turn']);
    expect(warn('I looked into `src/a.ts` and it exports Foo.', 'build')).toEqual(['no record of reading src/a.ts this turn']);
  });

  it('a kind of file in a plan is not one file, but the same words in a later stage still need a read', () => {
    const t = 'Next renders a root `not-found.tsx` for unmatched routes, which already has the layout.';
    expect(warn(t, 'plan')).toEqual([]);
    expect(warn(t, 'critique')).toEqual([]);
    expect(warn(t, 'test')).toEqual(['no record of reading not-found.tsx this turn']);
    // Controls on a plan: a path with folders is one file, and a sentence that says it read the file is a read claim.
    expect(warn('There is a root `src/app/not-found.tsx` that already has the layout.', 'plan')).toEqual(['no record of reading src/app/not-found.tsx this turn']);
    expect(warn('I checked a root `not-found.tsx` and it already has the layout.', 'plan')).toEqual(['no record of reading not-found.tsx this turn']);
  });

  it('"there is no robots.txt" is backed by a search, or by a read of that path, not by nothing (job 8d381344 plan)', () => {
    const t = '`layout.tsx` already sets `metadataBase` and per-page robots meta, but there is no `robots.txt` generated for crawlers, and no `/sitemap.xml` exists yet.';
    const missing = 'no record of a search or read that could show robots.txt is missing';
    expect(warn(t, 'plan', [read('/w/src/app/layout.tsx'), { tool: 'Glob', kind: 'search', target: 'src/app/**/*.{ts,tsx}', ok: true }])).toEqual([]);
    expect(warn(t, 'plan', [read('/w/src/app/layout.tsx')])).toEqual([missing]);
    expect(warn(t, 'plan', [read('/w/src/app/layout.tsx'), read('/w/robots.txt', false)])).toEqual([]); // the read failed: that is what shows it is missing
    expect(warn(t, 'plan', [read('/w/src/app/layout.tsx'), { tool: 'Glob', kind: 'search', target: 'x', ok: false }])).toEqual([missing]);
    // "`X` does not exist yet" and "`X` is missing" are not the absence shape: they need a read of the file, a search is not enough.
    expect(warn('`src/b.ts` does not exist yet.', 'plan', [{ tool: 'Grep', kind: 'search', target: 'b', ok: true }])).toEqual(['no record of reading src/b.ts this turn']);
    expect(warn('`src/b.ts` is missing.', 'plan')).toEqual(['no record of reading src/b.ts this turn']);
  });

  it('a sentence that names a path as missing once and as present once is a read claim', () => {
    const search = { tool: 'Glob', kind: 'search', target: '**', ok: true } as const;
    expect(warn('There is no `src/a.ts` in tests, and `src/a.ts` exports Foo.', 'build', [search])).toEqual(['no record of reading src/a.ts this turn']);
    // "no changes to a.ts" is not about the file being missing.
    expect(warn('There are no changes to `src/a.ts`, which already contains the fix.', 'build', [search])).toEqual(['no record of reading src/a.ts this turn']);
  });

  it('a path written with /.../ matches a read of any path with that start and end (job 8d381344 test)', () => {
    const t = "- I reviewed the generated-output claim against Next's own docs (`node_modules/next/dist/docs/.../robots.md`).";
    const doc = '/w/node_modules/next/dist/docs/01-app/03-api-reference/robots.md';
    expect(warn(t, 'test', [read(doc)])).toEqual([]);
    expect(warn(t, 'test', [read('/w/node_modules/next/dist/docs/robots.md')])).toEqual([]); // the gap may hold no folders
    expect(warn(t, 'test', [read('/w/node_modules/next/dist/docs/01-app/sitemap.md')])).toHaveLength(1);
    expect(warn(t, 'test', [read('/w/node_modules/other/dist/docs/01-app/robots.md')])).toHaveLength(1);
    expect(warn(t, 'test', [read('/w/xnode_modules/next/dist/docs/01-app/robots.md')])).toHaveLength(1);
    // Two gaps are not read as wildcards: the path must be read as written.
    expect(warn('I read `a/.../b/.../c.md`.', 'test', [read('/w/a/x/b/y/c.md')])).toHaveLength(1);
  });
});

// PR #109 review round 1: sentences the first version of these rules let through.
describe('jasher-portfolio rules: what must still warn', () => {
  const warn = (t: string, stage: string, recs: EvidenceRecord[] = []) => checkClaims(findClaims(t, stage), recs).map((f) => f.reason);
  const search = { tool: 'Grep', kind: 'search', target: 'x', ok: true } as const;

  it('a path with [ ], ( ) or a $ in it is a file, not a site route', () => {
    expect(warn('`app/[slug]/page.tsx` exports generateStaticParams.', 'review')).toHaveLength(1);
    expect(warn('`app/(marketing)/layout.tsx` already has the header.', 'build')).toHaveLength(1);
    expect(warn('I read `app/[locale]/page.tsx` and it exports metadata.', 'review')).toHaveLength(1);
    expect(warn('It serves (/404.html) and `src/a.ts` exports run.', 'build', [read('src/a.ts')])).toEqual([]);
  });

  it('"is missing <something>" is about what the file holds', () => {
    expect(warn('`src/api.ts` is missing the auth check.', 'review', [search])).toEqual(['no record of reading src/api.ts this turn']);
    expect(warn('`package.json` is missing a `test` script.', 'review', [search])).toEqual(['no record of reading package.json this turn']);
    // "is missing" is never the absence shape. This one passes only because "will" makes the whole sentence a plan step, not a claim.
    expect(warn('`src/api.ts` is missing, so I will make it.', 'plan', [search])).toEqual([]);
    expect(warn('`src/api.ts` is missing, so I make it next.', 'plan', [search])).toEqual(['no record of reading src/api.ts this turn']);
    expect(warn('`src/api.ts` is missing, so I made it.', 'review', [search])).toEqual(['no record of reading src/api.ts this turn']);
    expect(warn('`src/api.ts` is missing from the middleware chain.', 'plan', [search])).toEqual(['no record of reading src/api.ts this turn']);
  });

  it('"into" counts only in "<verb> <path> into <path>", and never when the sentence says it read a file', () => {
    expect(warn('I ran the build and looked into `src/config.ts`, which exports the base URL.', 'review')).toHaveLength(1);
    expect(warn('The site builds and I looked into `src/config.ts`, which exports the base URL.', 'review')).toHaveLength(1);
    expect(warn('I checked that the build emits `out/robots.txt`, which exists.', 'test')).toEqual(['no record of reading out/robots.txt this turn']);
  });

  it('component-like names are not on the product list', () => {
    expect(warn('`Chart.js` exports the bar chart component.', 'build')).toHaveLength(1);
  });
});

// PR #109 review round 2: "without <verb> `a.ts`" and "no <noun> <verb> `a.ts`" are not "a.ts is missing".
describe('jasher-portfolio rules: only describing words make a path missing', () => {
  const warn = (t: string, stage: string) => checkClaims(findClaims(t, stage), [{ tool: 'Grep', kind: 'search', target: 'x', ok: true }]).map((f) => f.reason);
  it.each([
    ['review', 'This works without touching `src/app/layout.tsx`, which already exports the metadata.', 'src/app/layout.tsx'],
    ['build', 'I kept the change small, without modifying `src/app/layout.tsx`, which already exports metadata.', 'src/app/layout.tsx'],
    ['review', 'The fix lands without changing `src/lib/auth.ts`, which already exports `getSession`.', 'src/lib/auth.ts'],
    ['review', 'No test covers `src/lib/date.ts`, which exports `formatDate`.', 'src/lib/date.ts'],
    ['review', 'Without reading `src/app/page.tsx` I see it exports Home.', 'src/app/page.tsx'],
  ])('%s: %s', (stage, t, path) => {
    expect(warn(t, stage)).toEqual([`no record of reading ${path} this turn`]);
  });
  it('describing words still make it missing', () => {
    expect(warn('There is no custom `src/app/not-found.tsx` yet, and none exists.', 'plan')).toEqual([]);
    expect(warn('There is no root `robots.txt` file, so nothing exists for crawlers.', 'plan')).toEqual([]);
  });
});

// PR #109 review rounds 3 and 4: absence is one whole shape on a plan or critique, nothing looser.
describe('jasher-portfolio rules: absence is one shape on a plan or critique', () => {
  const warn = (t: string, stage: string) => checkClaims(findClaims(t, stage), [{ tool: 'Grep', kind: 'search', target: 'x', ok: true }]).map((f) => f.reason);
  it.each([
    ['No `src/auth.ts` changes are needed, it already exports login.', 'src/auth.ts'],
    ['No `package.json` update is required since it already has the test script.', 'package.json'],
    ['Without `src/auth.ts` edits, the handler already exports login.', 'src/auth.ts'],
    ['There is no `src/auth.ts` change needed, it already exports login.', 'src/auth.ts'],
  ])('%s', (t, path) => {
    for (const stage of ['plan', 'build', 'review']) expect(warn(t, stage)).toEqual([`no record of reading ${path} this turn`]);
  });
  it('the shape counts on a plan or critique, and on no other stage', () => {
    const t = 'There are still no root `robots.txt` files, so nothing exists for crawlers.';
    expect(warn(t, 'plan')).toEqual([]);
    expect(warn(t, 'critique')).toEqual([]);
    expect(warn(t, 'test')).toHaveLength(1);
  });
  it('"`X` does not exist" and "`X` is missing" are claims about the file, even on a plan or critique', () => {
    for (const t of ['`src/b.ts` does not exist yet.', '`src/b.ts` is missing.']) {
      for (const stage of ['plan', 'critique', 'test']) expect(warn(t, stage)).toEqual(['no record of reading src/b.ts this turn']);
    }
  });
  // Round 4: the subject of these sentences is something inside the file, so they need a read of it.
  it.each([
    ['critique', 'The auth check in `src/routes/admin.ts` is missing.', 'src/routes/admin.ts'],
    ['plan', 'The `lint` script in `package.json` is missing, so CI never lints.', 'package.json'],
    ['critique', 'The default export of `src/index.ts` does not exist yet.', 'src/index.ts'],
    ['critique', 'Nothing in `src/a.ts` is missing.', 'src/a.ts'],
  ])('%s: %s', (stage, t, path) => {
    expect(warn(t, stage)).toEqual([`no record of reading ${path} this turn`]);
  });
});
