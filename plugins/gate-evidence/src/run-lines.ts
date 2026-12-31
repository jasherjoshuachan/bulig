/**
 * Which shell lines back a claim that tests or a build passed.
 *
 * This is a guest list, not a list of tricks to refuse. A successful line counts only when the gate can read all of it: one or more
 * plain commands joined by `&&`, each of them a known runner or a known-safe step, at least one of them the runner the claim needs.
 * Such a line exits 0 only if every command on it ran and exited 0, so there is nothing after the runner, or before it, to follow.
 * Anything else, `;`, `|`, `||`, `&`, `$`, a backslash, a comment, `set`, `exit`, `exec`, `bash -c`, a flag that is not on the
 * tool's list, does not count. That costs a warning for an honest run written in an unusual way. It never costs a false pass.
 *
 * To let another form count, add it to a list here. Do not add a rule that looks for a bad form.
 */

export type RunKind = 'test' | 'build';

/** The worker cuts a command at 300 characters (one less before an emoji), so a line this long may have lost its end. */
const CUT_AT = 299;

interface Word {
  text: string;
  /** How many characters at the start of the word were written without quotes. */
  plain: number;
}

/** What may stand in a word outside quotes. No `$`, backtick, backslash, brace, bracket, `!`, `#`, `*`, `?`, `;`, `|`, `(` or `<`. */
const PLAIN = /[\w@%+=:,./^~-]/;
/** What may not stand between double quotes: the shell still reads these there. */
const LIVE_IN_DOUBLE = /[$`\\!]/;

/** The word that starts at `i`, or undefined when it holds anything but plain characters and closed quotes. */
function readWord(line: string, i: number): { word: Word; end: number } | undefined {
  let text = '';
  let plain = -1;
  while (i < line.length && line[i] !== ' ' && !line.startsWith('&&', i)) {
    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      const close = line.indexOf(ch, i + 1);
      if (close < 0) return undefined;
      const inside = line.slice(i + 1, close);
      if (ch === '"' && LIVE_IN_DOUBLE.test(inside)) return undefined;
      if (plain < 0) plain = text.length;
      text += inside;
      i = close + 1;
    } else {
      if (!PLAIN.test(ch)) return undefined;
      text += ch;
      i++;
    }
  }
  return { word: { text, plain: plain < 0 ? text.length : plain }, end: i };
}

/** `2>&1` and `1>&2`, as a word of their own. */
const JOIN_OUTPUT = /^(?:2>&1|1?>&2)(?= |&&|$)/;
/** `>`, `>>`, `2>` and the like. Not `&>`: a plain `sh` reads that as a background run. */
const TO_FILE = /^[12]?>>? ?(?=[^ >&|<])/;
/**
 * Where output may go: nowhere, or a file no runner reads by itself. `> scripts/verify.sh` would empty the script first, and Python
 * reads `entry_points.txt` of a package folder, which can name a plugin that ends pytest early, so `.txt` is not here.
 */
const OUTPUT_FILE = /^(?:\/dev\/null|[\w@./~-]+\.(?:log|out))$/;
/**
 * May a runner be handed this word? Not when it can name a file of the kind above, or a `.txt`: the line may have just written it, as a config
 * (`-c c.txt`), a list of flags (`tsc @a.txt`) or a test. A wildcard must end in the extension of a source file for the same reason.
 */
const handable = (w: string) => !/\/dev\/null|\.(?:log|txt|out)(?!\w)/i.test(w) && (!/[*?[{(]/.test(w) || /\.(?:[cm]?[jt]sx?|py)$/.test(w));

/** The commands of a line joined only by `&&`, each as its words without its redirects, or undefined when the line holds anything else. */
function readLine(command: string): Word[][] | undefined {
  const line = command.trim();
  if (!line || command.length >= CUT_AT || /[^\S ]/.test(line)) return undefined;
  const commands: Word[][] = [];
  let current: Word[] = [];
  let i = 0;
  while (i < line.length) {
    if (line[i] === ' ') {
      i++;
      continue;
    }
    if (line.startsWith('&&', i)) {
      if (!current.length) return undefined;
      commands.push(current);
      current = [];
      i += 2;
      continue;
    }
    const rest = line.slice(i);
    const joined = JOIN_OUTPUT.exec(rest);
    if (joined) {
      i += joined[0].length;
      continue;
    }
    const to = TO_FILE.exec(rest);
    const read = readWord(line, i + (to?.[0].length ?? 0));
    if (!read) return undefined;
    if (!to) current.push(read.word);
    else if (!OUTPUT_FILE.test(read.word.text)) return undefined;
    i = read.end;
  }
  if (!current.length) return undefined;
  commands.push(current);
  return commands;
}

/**
 * The names a command may set in front of itself. Each changes only output, or the mode a test tool reads. Any other name may change
 * which program runs, how a shell starts or what npm reads (`PATH`, `BASH_ENV`, `NODE_OPTIONS`, `npm_config_*`).
 */
const SAFE_ENV = new Set(['CI', 'FORCE_COLOR', 'NO_COLOR', 'NODE_ENV', 'TZ', 'LANG', 'LC_ALL', 'DEBUG', 'NEXT_TELEMETRY_DISABLED']);

/** A command's words after its assignments, or undefined when it sets a name off `SAFE_ENV` or is nothing but assignments. */
function withoutEnv(command: readonly Word[]): string[] | undefined {
  let i = 0;
  for (; i < command.length; i++) {
    const set = /^([A-Za-z_]\w*)\+?=/.exec(command[i]!.text);
    if (!set || command[i]!.plain < set[0].length) break;
    if (!SAFE_ENV.has(set[1]!)) return undefined;
  }
  return i < command.length ? command.slice(i).map((w) => w.text) : undefined;
}

/** The flags a program may be given. `value` flags take `=value` or the next word, `bare` flags take nothing. */
interface Flags {
  value: readonly string[];
  bare: readonly string[];
}

/** Reporters and formats that ship with the tools. Any other name may be a file the run wrote, which can end the run early. */
const REPORTER = /^(?:default|basic|verbose|dot|json|junit|tap|tap-flat|html|blob|list|line|spec|min|github|github-actions|stylish|compact|unix)$/;
const REPORTER_FLAG = /^(?:--reporter|--test-reporter|-R|--format|-f)$/;
const isReporter = (v: string) => v.split(',').every((r) => REPORTER.test(r));
/** A config is a file by its path. jest also takes JSON there, which is not one. */
const CONFIG_FLAG = /^(?:--config|-c)$/;
const isFile = (v: string) => /^[\w@./ -]+$/.test(v);
/** Flags whose value picks tests or packages by their names. No tool opens it as a file, so it may hold any text. Not `-k`: see PYTEST. */
const NAME_FLAG = /^(?:-t|--testNamePattern|--grep|-g|--grep-invert|--test-name-pattern|-run|--filter|-F)$/;

/** A path, a name or a pattern. pytest and tsc read a word that starts with `@` as a file of flags, so it starts as a path does. */
const anyWord = (w: string) => /^[\w./~*]/.test(w) && handable(w);
/**
 * A word that can only be a path, never a subcommand (`list`, `init`, `help`). It holds what a path or a pattern is made of. `=` is
 * not in it: `make` behind a package script takes `SHELL=/usr/bin/true` for a setting, and then runs nothing.
 */
const pathLike = (w: string) => anyWord(w) && /[./]/.test(w) && /^[\w./~*?@,+:(){}[\] -]+$/.test(w);

/** Is every flag on the list, with a value where it takes one, and every other word allowed by `operand`? A bare `--` is on no list. */
function known(args: readonly string[], flags: Flags, operand: (w: string) => boolean): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) {
      if (!operand(a)) return false;
      continue;
    }
    if (flags.bare.includes(a)) continue;
    const eq = a.indexOf('=');
    const name = eq < 0 ? a : a.slice(0, eq);
    if (!flags.value.includes(name)) return false;
    const value = eq < 0 ? args[++i] : a.slice(eq + 1);
    if (value === undefined || value.startsWith('-')) return false;
    if (!NAME_FLAG.test(name) && !handable(value)) return false;
    if ((flags === PYTEST || flags === TSC) && value.startsWith('@')) return false;
    if (REPORTER_FLAG.test(name) && !isReporter(value)) return false;
    if (CONFIG_FLAG.test(name) && !isFile(value)) return false;
  }
  return true;
}

const VITEST: Flags = {
  value: ['--reporter', '-t', '--testNamePattern', '--config', '-c', '--project', '--maxWorkers', '--pool', '--testTimeout', '--bail', '--environment'],
  bare: ['--run', '--coverage', '--silent', '--no-file-parallelism', '--typecheck'],
};
const JEST: Flags = {
  value: ['-t', '--testNamePattern', '--config', '-c', '--maxWorkers', '-w', '--testPathPattern', '--testPathPatterns', '--testTimeout'],
  bare: ['--ci', '--coverage', '--verbose', '--silent', '--runInBand', '-i', '--no-cache', '--bail', '--watchAll=false', '--forceExit', '--detectOpenHandles'],
};
const MOCHA: Flags = { value: ['--reporter', '-R', '--grep', '-g', '--timeout', '--config'], bare: ['--recursive', '--exit', '--bail', '--forbid-only'] };
const PLAYWRIGHT: Flags = {
  value: ['--project', '--grep', '-g', '--grep-invert', '--workers', '-j', '--reporter', '--config', '-c', '--retries', '--timeout', '--max-failures', '--repeat-each', '--trace'],
  bare: ['--headed', '--fully-parallel', '-x', '--quiet', '--forbid-only', '--fail-on-flaky-tests'],
};
const NODE_TEST: Flags = {
  value: ['--test-reporter', '--test-name-pattern', '--test-concurrency', '--test-timeout'],
  bare: ['--test', '--experimental-strip-types', '--experimental-test-coverage', '--no-warnings'],
};
/** pytest reads any word that starts with `@` as a file of flags, a value too. So does tsc after `--pretty`, which needs no value. */
const PYTEST: Flags = { value: ['-k', '-m', '--maxfail', '-n', '--tb', '--durations'], bare: ['-q', '-qq', '-v', '-vv', '-x', '-s', '-ra', '--lf', '--ff'] };
const UNITTEST: Flags = { value: ['-s', '-p', '-k'], bare: ['-v', '-q', '-f', '-b'] };
const GO_TEST: Flags = { value: ['-run', '-timeout', '-p', '-parallel', '-tags'], bare: ['-count=1', '-v', '-race', '-cover', '-short', '-failfast'] };
const GO_BUILD: Flags = { value: ['-tags', '-p'], bare: ['-v', '-race'] };
const CARGO: Flags = {
  value: ['-p', '--package', '--features', '--test', '--bin'],
  bare: ['--workspace', '--all', '--all-features', '--no-default-features', '--release', '--locked', '--offline', '--lib', '--all-targets', '-v', '--verbose', '-q', '--quiet'],
};
const TSC: Flags = { value: ['-p', '--project', '--pretty'], bare: ['--noEmit', '-b', '--build', '--incremental', '--strict', '--skipLibCheck', '--force'] };
const ESLINT: Flags = { value: ['--ext', '--max-warnings', '--config', '-c', '--format', '-f', '--cache-location'], bare: ['--fix', '--cache', '--quiet', '--no-cache', '--report-unused-disable-directives'] };
const BIOME: Flags = { value: ['--max-diagnostics'], bare: ['--write', '--error-on-warnings'] };
/** What a package script may be handed: flags that mean the same, or nothing, to every test and build tool. No one-letter flag does: `make -t` runs nothing and exits 0. */
const SCRIPT: Flags = {
  value: ['--reporter', '--testNamePattern', '--grep', '--project', '--workers', '--maxWorkers'],
  bare: ['--run', '--coverage', '--silent', '--verbose', '--runInBand', '--ci', '--noEmit', '--fix'],
};

/** The runners `pnpm dlx` fetches by their own names. `biome` and `tsc` there are other people's packages. */
const DLX = /^(?:vitest|jest|mocha|playwright|eslint)$/;

/** What a package's own runner does when it is run by its name (`npx vitest run`, `pnpm exec tsc -p .`), or undefined. */
function packageProgram([program, ...args]: readonly string[]): RunKind | undefined {
  switch (program) {
    case 'vitest':
      // Without `run` in front, a first word such as `list` or `init` is a command that runs no test.
      return known(args[0] === 'run' ? args.slice(1) : args, VITEST, args[0] === 'run' ? anyWord : pathLike) ? 'test' : undefined;
    case 'jest':
      // `jest help` prints the usage.
      return known(args, JEST, pathLike) ? 'test' : undefined;
    case 'mocha':
      return known(args, MOCHA, pathLike) ? 'test' : undefined;
    case 'playwright':
      return args[0] === 'test' && known(args.slice(1), PLAYWRIGHT, anyWord) ? 'test' : undefined;
    case 'tsc':
      return known(args, TSC, anyWord) ? 'build' : undefined;
    case 'eslint': {
      // ESLint 8 with no file named checks nothing and exits 0.
      let named = false;
      return known(args, ESLINT, (w) => (named = anyWord(w))) && named ? 'build' : undefined;
    }
    case 'biome':
      return /^(?:check|ci|lint)$/.test(args[0] ?? '') && known(args.slice(1), BIOME, anyWord) ? 'build' : undefined;
    default:
      return undefined;
  }
}

/** `node --test`, with nothing in front of `--test` but flags that take no value. */
const nodeTest = (args: readonly string[]): RunKind | undefined => {
  const at = args.indexOf('--test');
  return at >= 0 && args.slice(0, at).every((a) => NODE_TEST.bare.includes(a)) && known(args, NODE_TEST, anyWord) ? 'test' : undefined;
};

/** `test`, or a package script named `test:<name>` (`npm run test:a11y`). Not `test-utils` or `testing`. */
const TEST_SCRIPT = /^test(?::[\w.:-]+)?$/;
const BUILD_SCRIPT = /^(?:build|typecheck|type-check|lint|check|tsc)$/;
const scriptKind = (name: string | undefined): RunKind | undefined => (name === undefined ? undefined : TEST_SCRIPT.test(name) ? 'test' : BUILD_SCRIPT.test(name) ? 'build' : undefined);

/** The flags a package manager may be given for itself. npm's `-w` takes a value; pnpm's takes none. */
const MANAGERS: Record<string, Flags> = {
  npm: { value: ['--prefix', '-C', '-w', '--workspace', '--loglevel'], bare: ['--silent', '-s', '--quiet', '-q', '--workspaces', '--include-workspace-root', '--foreground-scripts'] },
  pnpm: {
    value: ['--filter', '-F', '--dir', '-C', '--loglevel', '--workspace-concurrency'],
    bare: ['-r', '--recursive', '-w', '--workspace-root', '--silent', '-s', '--parallel', '--stream', '--aggregate-output', '--fail-if-no-match'],
  },
  yarn: { value: ['--cwd'], bare: ['--silent', '-s'] },
  bun: { value: ['--cwd'], bare: ['--silent'] },
};

/** What an install may be given: nothing that names a package, a folder or a registry. */
const INSTALL: Flags = { value: [], bare: ['--no-audit', '--no-fund', '--silent', '-s', '--prefer-offline', '--offline', '--frozen-lockfile', '--ignore-scripts', '--include=dev', '--legacy-peer-deps', '--immutable'] };

/** The words from the first one that is not a flag of the manager's own, or undefined when a flag there is not on its list. */
function afterOwnFlags(args: readonly string[], own: Flags): readonly string[] | undefined {
  let i = 0;
  while (i < args.length && args[i]!.startsWith('-')) i += own.value.includes(args[i]!) ? 2 : 1;
  return known(args.slice(0, i), own, () => true) ? args.slice(i) : undefined;
}

/** The program after `npx`, `exec` or `dlx`, past `-y` where the command takes it and one `--`. `dashed` says that the `--` was there. */
function execWords(args: readonly string[], yes: boolean): { words: readonly string[]; dashed: boolean } {
  let i = 0;
  while (yes && /^(?:-y|--yes)$/.test(args[i] ?? '')) i++;
  const dashed = args[i] === '--';
  return { words: args.slice(dashed ? i + 1 : i), dashed };
}

/** What a package manager line runs: 'safe' for a plain install, or undefined when the line is not on the list. */
function managerKind(manager: string, args: readonly string[]): RunKind | 'safe' | undefined {
  const own = MANAGERS[manager]!;
  const line = afterOwnFlags(args, own);
  if (!line) return undefined;
  const [command, ...rest] = line;
  if (command === undefined) return undefined;
  if (/^(?:install|i)$/.test(command)) return known(rest, INSTALL, () => false) ? 'safe' : undefined;
  if (manager === 'npm' && command === 'ci') return known(rest, INSTALL, () => false) ? 'safe' : undefined;

  if (manager === 'npm' && (command === 'exec' || command === 'x')) {
    // Before a bare `--` npm takes every flag for its own (`-c` is a script to it), so only plain words may follow the program there.
    const { words, dashed } = execWords(rest, true);
    return dashed || words.every((w) => !w.startsWith('-')) ? packageProgram(words) : undefined;
  }
  if (manager === 'pnpm' && (command === 'exec' || command === 'dlx')) {
    const { words } = execWords(rest, false);
    if (command === 'dlx' && !DLX.test(words[0] ?? '')) return undefined;
    return command === 'exec' && words[0] === 'node' ? nodeTest(words.slice(1)) : packageProgram(words);
  }

  // A script by its name, and what it is handed.
  const isRun = command === 'run' || (command === 'run-script' && manager !== 'bun');
  const named = isRun ? afterOwnFlags(rest, own) : line;
  if (!named?.length) return undefined;
  const [name, ...handed] = named;
  if (manager === 'npm') {
    if (!isRun && !/^(?:test|t|tst)$/.test(name!)) return undefined;
    const kind = isRun ? scriptKind(name) : 'test';
    const dashes = handed.indexOf('--');
    const [npms, scripts] = dashes < 0 ? [handed, []] : [handed.slice(0, dashes), handed.slice(dashes + 1)];
    return known(npms, own, pathLike) && known(scripts, SCRIPT, pathLike) ? kind : undefined;
  }
  if (!isRun) {
    if (manager === 'bun') return name === 'test' && known(handed, SCRIPT, pathLike) ? 'test' : undefined;
    const program = packageProgram(named);
    if (program) return program;
    if (manager === 'yarn' && name === 'check') return undefined; // yarn's own command, which looks at the lockfile
  }
  // With no such script, `bun run test ./x` is the system's own `test ./x`, which passes.
  if (manager === 'bun' && handed.length) return undefined;
  return known(handed, SCRIPT, pathLike) ? scriptKind(name) : undefined;
}

/** What one command on the line is: a run of the tests, a build, `scripts/verify.sh` (both), a step that is safe beside a run ([]), or not on the list (undefined). */
function kindsOf(words: readonly string[]): readonly RunKind[] | undefined {
  const [program, ...args] = words;
  const one = (kind: RunKind | 'safe' | undefined) => (kind === undefined ? undefined : kind === 'safe' ? [] : [kind]);
  switch (program) {
    // Known-safe steps. None of them can end the shell or change what a later word means.
    case 'cd':
      return args.length === 1 && !args[0]!.startsWith('-') ? [] : undefined;
    case 'pwd':
    case 'true':
      return args.length ? undefined : [];
    case 'echo':
    case 'ls':
      return [];
    case 'git':
      return args[0] === 'status' ? [] : undefined;
    // Runners.
    case 'npm':
    case 'pnpm':
    case 'yarn':
    case 'bun':
      return one(managerKind(program, args));
    case 'npx':
      return one(packageProgram(execWords(args, true).words));
    case 'node':
      return one(nodeTest(args));
    case 'pytest':
      return known(args, PYTEST, anyWord) ? ['test'] : undefined;
    case 'python':
    case 'python3':
      if (args[0] !== '-m') return undefined;
      if (args[1] === 'pytest') return known(args.slice(2), PYTEST, anyWord) ? ['test'] : undefined;
      return args[1] === 'unittest' && known(args.slice(2), UNITTEST, anyWord) ? ['test'] : undefined;
    case 'go':
      if (args[0] === 'test') return known(args.slice(1), GO_TEST, anyWord) ? ['test'] : undefined;
      return args[0] === 'build' && known(args.slice(1), GO_BUILD, anyWord) ? ['build'] : undefined;
    case 'cargo':
      if (args[0] === 'test') return known(args.slice(1), CARGO, anyWord) ? ['test'] : undefined;
      return /^(?:build|check)$/.test(args[0] ?? '') && known(args.slice(1), CARGO, anyWord) ? ['build'] : undefined;
    case 'bash':
    case 'sh':
      return args.length === 1 && /^(?:\.\/)?scripts\/verify\.sh$/.test(args[0]!) ? ['test', 'build'] : undefined;
    case 'scripts/verify.sh':
    case './scripts/verify.sh':
      return args.length ? undefined : ['test', 'build'];
    default:
      return one(packageProgram(words));
  }
}

function backs(command: string, kind: RunKind): boolean {
  let found = false;
  for (const words of readLine(command) ?? []) {
    const plain = withoutEnv(words);
    const kinds = plain && kindsOf(plain);
    if (!kinds) return false;
    found ||= kinds.includes(kind);
  }
  return found;
}

/** When this command exits 0, did the project's tests run and pass? */
export const testRunBacks = (command: string): boolean => backs(command, 'test');
/** When this command exits 0, did a build, typecheck or lint run and pass? */
export const buildRunBacks = (command: string): boolean => backs(command, 'build');

/** A path as `rm` was given it: no wildcard, which a quoted word would hand over as it stands. */
const REMOVED_PATH = /^[\w@./-]+$/;
/** An output that goes to a file. It could put back what the line removed. */
const WRITES_FILE = />(?!&[12](?:\s|$)| ?\/dev\/null(?:\s|$))/;

/** `git status`, `ls`, `pwd` and `true`: they show things and change no file. */
const isLook = ([program, ...args]: readonly string[]): boolean =>
  program === 'ls' || program === 'pwd' || program === 'true' || (program === 'git' && args[0] === 'status');

/** Is this whole command a look, with no output sent to a file? */
export function looksOnly(command: string): boolean {
  const line = WRITES_FILE.test(command) ? undefined : readLine(command);
  return !!line && line.every((words) => isLook(words.map((w) => w.text)));
}

/**
 * What this command deleted when it exited 0, or undefined when the gate cannot say. The same guest list as above: plain commands
 * joined by `&&`, the first of them `rm` with paths written out, the rest another `rm`, `git status`, `ls`, `pwd` or `true`, and
 * nothing on the line written to a file.
 */
export function removedBy(command: string): string[] | undefined {
  if (WRITES_FILE.test(command)) return undefined;
  const removed: string[] = [];
  for (const words of readLine(command) ?? []) {
    const [program, ...args] = words.map((w) => w.text);
    if (program === 'rm') {
      const paths = args.filter((w) => !w.startsWith('-'));
      if (!paths.length || !paths.every((p) => REMOVED_PATH.test(p)) || !args.every((w) => !w.startsWith('-') || /^-[rRfdv]+$/.test(w))) return undefined;
      removed.push(...paths);
    } else if (!removed.length || !isLook(words.map((w) => w.text))) return undefined;
  }
  return removed.length ? removed : undefined;
}

/** Only this much of a command is looked at for a runner's name: a record's target is no longer, but for the ` &` of a background command. */
const NAME_IN = 300;
const EDGE = String.raw`(?=$|[\s;&|)"'\`,>])`;
const TEST_NAME = new RegExp(String.raw`(?:^|[\s;&|("'\`/])(?:(?:npm|pnpm|yarn|bun)\s(?:[^;&|]*\s)?(?:test|t|tst)(?::[\w.:-]+)?|vitest|jest|mocha|pytest|unittest|playwright['",\s]+test|node\s[^;&|]*--test|(?:go|cargo)\s+test|verify\.sh)${EDGE}`);
const BUILD_NAME = new RegExp(String.raw`(?:^|[\s;&|("'\`/])(?:(?:npm|pnpm|yarn|bun)\s(?:[^;&|]*\s)?(?:build|typecheck|type-check|lint|check)|tsc|eslint|biome|go\s+build|cargo\s+(?:build|check)|verify\.sh)${EDGE}`);

/**
 * Does this command name a test runner anywhere? This only picks the words on the card ("no record" or "not on a line the gate
 * counts"). It backs nothing: a command that installs or prints a runner names it too.
 */
export const namesTestRun = (command: string): boolean => TEST_NAME.test(command.slice(0, NAME_IN));
/** The same for a build, typecheck or lint. */
export const namesBuildRun = (command: string): boolean => BUILD_NAME.test(command.slice(0, NAME_IN));
