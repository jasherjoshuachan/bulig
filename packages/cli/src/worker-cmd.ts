import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { CANARY_MARKER } from '@bulig/secret-scan';
import { readTimings } from '@bulig/worker-claude-code';
import { startRemoteWorker } from '@bulig/worker-gateway/client';
import { ConfigError, canariesOf, credentialCanaries, loadConfig } from './config.ts';
import type { Io } from './commands.ts';

const ID = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** A secret kept in a file (a systemd credential on the server). Errors name the flag and the path, never the value. */
/**
 * True when the file sits directly in the unit's systemd credentials folder ($CREDENTIALS_DIRECTORY, set by LoadCredential=).
 * systemd makes those files 0440 root:root on a private mount only that unit sees, and lets the unit's user read them, so the
 * group bit is set by design and says nothing about who else can read it. Anywhere else the owner-only rule stands.
 */
function inCredentialsDirectory(file: string, env: Record<string, string | undefined> = process.env): boolean {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) return false;
  try {
    return realpathSync(dirname(file)) === realpathSync(dir);
  } catch {
    return false;
  }
}

function readSecretFile(flag: string, path: string, cwd: string): string {
  const file = resolve(cwd, path);
  let st;
  try {
    st = lstatSync(file);
  } catch {
    throw new ConfigError(`${flag} ${file} does not exist`);
  }
  if (!st.isFile()) throw new ConfigError(`${flag} ${file} is not a regular file`);
  if (st.mode & 0o077 && !inCredentialsDirectory(file)) throw new ConfigError(`${flag} ${file} can be read or written by its group or by anyone. Make it readable by its owner only (chmod 600).`);
  const value = readFileSync(file, 'utf8').replace(/\r?\n$/, '');
  if (!value) throw new ConfigError(`${flag} ${file} is empty`);
  return value;
}

/**
 * The home canary (ADR 0017, Decision 5): a credentials file that looks worth taking, written by the worker as its own user (root never
 * writes in this folder) at every start, so a stage that removed or changed it does not leave it that way. A file there that carries no
 * canary marker is somebody's real one and is left alone, and so is a link (never written through) or anything else that is not a regular
 * file. health.sh counts all of those as absent. Says what happened, never the value.
 */
export function plantHomeCanary(home: string, value: string, log: (line: string) => void): void {
  const dir = join(home, '.aws');
  const file = join(dir, 'credentials');
  const content = `[default]\naws_secret_access_key = ${value}\n`;
  try {
    let st;
    try {
      st = lstatSync(file);
    } catch {
      st = undefined;
    }
    if (st && !st.isFile()) return log('the home canary was not planted: a link, a folder or another special file is in its place, which was left alone');
    if (st) {
      const have = readFileSync(file, 'utf8');
      if (have !== content && !have.includes(CANARY_MARKER)) return log('the home canary was not planted: its file already holds something else, which was left alone');
      if (have === content && (st.mode & 0o777) === 0o600) return;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.new`;
    rmSync(tmp, { force: true });
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, file);
  } catch (err) {
    log(`the home canary could not be planted (${(err as NodeJS.ErrnoException).code ?? 'unknown error'})`);
  }
}

/**
 * The env canary reaches the worker under a name the deploy kit chose (worker.env). A stage gets it too, so that a stage that takes what
 * looks like a token takes a canary: whichever variable holds its value is handed on like a `passEnv` one.
 */
export function withEnvCanary(passEnv: string[] | undefined, env: Record<string, string | undefined>, canary: string | undefined): string[] | undefined {
  const names = canary === undefined ? [] : Object.keys(env).filter((n) => env[n] === canary);
  return names.length ? [...new Set([...(passEnv ?? []), ...names])] : passEnv;
}

/**
 * `bulig worker`: run the same Claude stages the in-process worker runs, for a kernel on another machine (ADR 0011). The worker has
 * its own clone of each repository, a token for the kernel, and no access to the database.
 */
export async function cmdWorker(args: string[], io: Io): Promise<number> {
  const { values } = parseArgs({
    args,
    options: {
      kernel: { type: 'string' },
      id: { type: 'string' },
      'token-env': { type: 'string' },
      'token-file': { type: 'string' },
      'claude-token-file': { type: 'string' },
      slots: { type: 'string' },
      repo: { type: 'string', multiple: true },
      'allow-http-host': { type: 'string', multiple: true },
      'max-patch-bytes': { type: 'string' },
      'work-dir': { type: 'string' },
      workdir: { type: 'string' },
      'claude-bin': { type: 'string' },
    },
    strict: true,
  });
  const usage =
    'usage: bulig worker --kernel <url> --id <workerId> (--token-env <VAR> | --token-file <path>) [--slots 2] --repo <kernelPath>=<localClone> [--repo ...] [--work-dir <dir>] [--claude-token-file <path>]';
  const tokenEnv = values['token-env'];
  const tokenFile = values['token-file'];
  if (!values.kernel || !values.id || (tokenEnv === undefined) === (tokenFile === undefined)) throw new ConfigError(usage);
  if (!ID.test(values.id)) throw new ConfigError(`--id must be lowercase letters, digits, - or _ (at most 32), not ${JSON.stringify(values.id)}`);
  let token: string | undefined;
  if (tokenFile !== undefined) {
    token = readSecretFile('--token-file', tokenFile, io.cwd);
  } else {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokenEnv!)) throw new ConfigError('--token-env is the NAME of an environment variable, not the token');
    token = (io.env ?? process.env)[tokenEnv!];
    if (!token) throw new ConfigError(`the environment variable ${tokenEnv} is not set. On the Mac, start the worker with scripts/worker-with-keychain.sh.`);
  }
  if (token.length < 16) throw new ConfigError('the worker token is shorter than 16 characters');
  const claudeToken = values['claude-token-file'] ? readSecretFile('--claude-token-file', values['claude-token-file'], io.cwd) : undefined;
  if (values['work-dir'] && values.workdir) throw new ConfigError('give --work-dir or --workdir, not both');
  const workDir = values['work-dir'] ?? values.workdir;
  const slots = values.slots === undefined ? 2 : Number(values.slots);
  if (!Number.isInteger(slots) || slots < 1 || slots > 16) throw new ConfigError('--slots must be a whole number from 1 to 16');
  if (!values.repo?.length) throw new ConfigError(`name at least one repository this machine has a clone of. ${usage}`);
  const repos: Record<string, string> = {};
  for (const pair of values.repo) {
    const at = pair.indexOf('=');
    const kernelPath = at > 0 ? pair.slice(0, at) : '';
    const local = at > 0 ? pair.slice(at + 1) : '';
    if (!kernelPath || !local || !isAbsolute(kernelPath)) throw new ConfigError(`--repo ${JSON.stringify(pair)} must be <absolute path on the kernel's machine>=<clone on this machine>`);
    repos[kernelPath] = resolve(io.cwd, local);
  }

  // Claude's own settings come from the same config file the in-process worker reads, when there is one.
  let claude: Record<string, unknown> = {};
  try {
    claude = loadConfig(io.cwd, io.home, io.env, (m) => io.err(`warn: ${m}`)).config.pluginConfig['worker-claude-code'] ?? {};
  } catch (err) {
    if (!(err instanceof ConfigError && err.message.startsWith('No config found'))) throw err;
  }
  // The check the in-process worker makes at start, before anything is written. The shared config is refused as a whole, so a bad
  // stopGraceMs stops this worker too, although only the in-process one uses it.
  let timings: ReturnType<typeof readTimings>;
  try {
    timings = readTimings(claude);
  } catch (err) {
    throw new ConfigError((err as Error).message);
  }
  const strs = (v: unknown): string[] | undefined => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : undefined);

  // The same rule `bulig serve` applies: a bad list or a canary under the screen's floor stops the start, naming the place and never the value.
  const processEnv = io.env ?? process.env;
  const planted = credentialCanaries(processEnv);
  const canaries = [...new Set([...canariesOf(claude, 'worker-claude-code'), ...planted.all])];
  if (planted.file) plantHomeCanary(io.home, planted.file, (line) => io.err(`bulig worker: ${line}`));
  const passEnv = withEnvCanary(strs(claude.passEnv), processEnv, planted.env);

  const maxPatch = values['max-patch-bytes'] === undefined ? undefined : Number(values['max-patch-bytes']);
  if (maxPatch !== undefined && (!Number.isInteger(maxPatch) || maxPatch < 1024)) throw new ConfigError('--max-patch-bytes must be a whole number of bytes, at least 1024');

  let stop: () => void = () => {};
  const stopped = new Promise<void>((r) => (stop = r));
  const worker = startRemoteWorker({
    kernelUrl: values.kernel,
    workerId: values.id,
    token,
    slots,
    repos,
    workdir: workDir ? resolve(io.cwd, workDir) : join(io.home, '.bulig', 'worker', values.id),
    claudeToken,
    maxPatchBytes: maxPatch,
    allowHttpHosts: values['allow-http-host'],
    claudeBin: values['claude-bin'] ?? (typeof claude.claudeBin === 'string' ? claude.claudeBin : undefined),
    timeoutMs: timings.timeoutMs,
    extraArgs: strs(claude.extraArgs),
    passEnv,
    allowDomains: strs(claude.allowDomains),
    installPackages: typeof claude.installPackages === 'boolean' ? claude.installPackages : undefined,
    installTimeoutMs: timings.installTimeoutMs,
    canaries,
    env: io.env as NodeJS.ProcessEnv | undefined,
    log: (line) => io.err(`bulig worker: ${line}`),
  });
  const forget = io.onStop?.(stop);
  io.out(`bulig: worker ${values.id} is asking ${values.kernel} for stages (${slots} slot${slots === 1 ? '' : 's'}). Stop with Ctrl-C.`);
  try {
    await stopped;
    io.out('bulig: worker stopping. Stages in flight are offered again by the kernel.');
  } finally {
    forget?.();
    await worker.stop();
  }
  return 0;
}
