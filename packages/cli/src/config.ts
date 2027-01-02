import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { MIN_SCREEN_CHARS } from '@bulig/secret-scan';
import { z } from 'zod';

/** The two checks that sit between the worker and the pipeline. Both are on by default, in `warn` mode. */
export const GATE_PLUGINS = ['gate-evidence', 'gate-promise'] as const;
/** What runs when the config has no `enabled` list. The gates are in it; see `defaultEnabled` for how to leave one out. */
export const BUILTIN_PLUGINS = ['channel-cli', 'worker-claude-code', ...GATE_PLUGINS, 'github', 'pipeline-dev'] as const;
/**
 * Plugins the CLI ships but leaves off until the config turns them on, because they need setup. live-check is for the Eyes (ADR 0015).
 * memory keeps lessons and notes and answers recalls (ADR 0016); pipeline-dev asks it only when granted "memory.read".
 */
export const OPT_IN_PLUGINS = ['channel-telegram', 'live-check', 'memory'] as const;
/**
 * Plugins only `serve` loads, off until the config enables them: the endpoint for workers on other machines (ADR 0011), and the
 * monitor (ADR 0016), whose checks run on their own timers for as long as the process lives. A one-off command would run each
 * check once and keep a state change no chat ever saw, so `run` and the other one-off commands leave it out. self-diagnosis (ADR 0019)
 * looks once a day and makes a job, which a one-off command must not do on the side.
 */
export const SERVER_PLUGINS = ['worker-gateway', 'monitor', 'self-diagnosis'] as const;

/**
 * Where the kernel keeps its record. SQLite at `dbPath` is the default. For Postgres the config holds only the NAME of the
 * environment variable that carries the connection string, so a password never lands in a file that gets committed or copied.
 */
const StoreSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('sqlite') }),
  z.strictObject({
    kind: z.literal('postgres'),
    urlEnv: z
      .string()
      .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'urlEnv is the name of an environment variable, such as BULIG_DATABASE_URL, not the connection string'),
    /** A file in $CREDENTIALS_DIRECTORY (systemd LoadCredential=) that holds the connection string, for a server. When the file is there it wins over `urlEnv`. */
    urlCredential: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, 'urlCredential is a file name such as pg-url, not a path or the connection string')
      .optional(),
  }),
]);
export type StoreConfig = z.infer<typeof StoreSchema>;

/**
 * How long the executor lease lasts after a renewal, and how often it is renewed (ADR 0010). A longer lease rides out a host that stops
 * running for a while; the price is a longer wait after a crash, because the next kernel must let the old lease run out. Both or neither,
 * so nobody has to know the other's default. deploy/health.sh watches for a renewal for a little over the longest beat allowed here.
 */
const LeaseSchema = z
  .strictObject({ ttlMs: z.int().min(5_000).max(600_000), heartbeatMs: z.int().min(1_000).max(60_000) })
  .refine((l) => l.heartbeatMs * 2 <= l.ttlMs, 'heartbeatMs must be at most half of ttlMs, so one missed beat does not lose the lease');

const ConfigSchema = z.object({
  store: StoreSchema.optional(),
  dbPath: z.string().optional(),
  enabled: z.array(z.string()).optional(),
  grants: z.record(z.string(), z.array(z.string())).optional(),
  pluginConfig: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  eventCapabilities: z.record(z.string(), z.string()).optional(),
  packs: z.record(z.string(), z.string()).optional(),
  lease: LeaseSchema.optional(),
});

export interface BuligConfig {
  /** Which store the kernel runs on. `sqlite` (the default) uses the file at `dbPath`; `postgres` reads its connection string from the variable `urlEnv` names. */
  store: StoreConfig;
  dbPath: string;
  enabled: string[];
  grants: Record<string, string[]>;
  pluginConfig: Record<string, Record<string, unknown>>;
  /** Extra or changed event-to-capability rules, merged over the kernel defaults. */
  eventCapabilities: Record<string, string>;
  /** Plugins from outside this repository (ADR 0021): name to absolute folder. Only `serve` loads them, and only those `enabled` lists. */
  packs?: Record<string, string>;
  /** The executor lease's length and beat, in ms. Left out: the kernel's own, 30 s renewed every 10 s. */
  lease?: { ttlMs: number; heartbeatMs: number };
}

export class ConfigError extends Error {}

/**
 * The strings in a plugin config's `canaries`. A list that is not a list of strings, or holds a value too short for the screen to look
 * for (under MIN_SCREEN_CHARS), stops the start with a plain message: a bad list read as no canaries, or a canary every door skips,
 * would switch canary blanking off without a word. The message names the entry's place, never its value.
 */
export const canariesOf = (c: Record<string, unknown> | undefined, plugin: string): string[] => {
  const v = c?.canaries;
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) throw new ConfigError(`${plugin}: canaries must be a list of strings.`);
  // A value under the screen's floor is skipped by every door, so it would protect nothing and say nothing. Say it here, by place only.
  const short = v.findIndex((x) => [...x].length < MIN_SCREEN_CHARS);
  if (short !== -1) {
    throw new ConfigError(`${plugin}: canaries entry ${short + 1} is empty or shorter than ${MIN_SCREEN_CHARS} characters, which no screen looks for. Use a longer value.`);
  }
  return v as string[];
};

/**
 * The production canaries (ADR 0017, Decision 5) a systemd unit was given as the credential `canaries`: two lines, `env=<value>` (the one
 * planted in the worker's environment) and `file=<value>` (the one planted in the worker's home). No credential, or the unit's default
 * `none`, is no canaries. Anything else that is not those lines stops the start, naming the line and never the value.
 */
export function credentialCanaries(env: Record<string, string | undefined>): { env?: string; file?: string; all: string[] } {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) return { all: [] };
  let text: string;
  try {
    text = readFileSync(join(dir, 'canaries'), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { all: [] };
    throw new ConfigError(`the canaries credential cannot be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
  if (text.trim() === 'none') return { all: [] };
  const out: { env?: string; file?: string } = {};
  text.split('\n').forEach((line, i) => {
    if (line.trim() === '' || line.startsWith('#')) return;
    const m = /^(env|file)=(\S+)$/.exec(line);
    if (!m || [...m[2]!].length < MIN_SCREEN_CHARS) {
      throw new ConfigError(`the canaries credential: line ${i + 1} is not env=<value> or file=<value> with at least ${MIN_SCREEN_CHARS} characters.`);
    }
    out[m[1] as 'env' | 'file'] = m[2]!;
  });
  const all = [out.env, out.file].filter((v): v is string => v !== undefined);
  // An empty file would switch both canaries off without a word.
  if (all.length === 0) throw new ConfigError('the canaries credential holds no canary. Make it again, or remove it.');
  return { ...out, all };
}

export const defaultDbPath = (home: string) => join(home, '.bulig', 'bulig.sqlite');

/**
 * The `enabled` list when the config does not write one: the built-ins, gates included. A gate leaves the default list when
 * its own config says `"enabled": false`, so that line is the one switch for "this gate off". A config that does write `enabled`
 * is taken exactly as written: a gate it does not list stays off, whatever `pluginConfig` says.
 */
export function defaultEnabled(pluginConfig: Record<string, Record<string, unknown>>): string[] {
  return BUILTIN_PLUGINS.filter((n) => !(GATE_PLUGINS as readonly string[]).includes(n) || pluginConfig[n]?.enabled !== false);
}

const expand = (p: string, home: string, base: string) => {
  if (p === '~') return home;
  if (p.startsWith('~/')) return join(home, p.slice(2));
  return isAbsolute(p) ? p : resolve(base, p);
};

type Env = Record<string, string | undefined>;

/**
 * Where the config comes from, first match wins:
 *  1. `$CREDENTIALS_DIRECTORY/config`: a systemd credential (LoadCredential=config:/etc/bulig/config.json). The directory is made
 *     by systemd and private to the unit, so its mode is not checked.
 *  2. The file `$BULIG_CONFIG` names. It must be a regular file that only its owner can read or write, like a token file, because
 *     the config says where the secrets are. A path that is set but missing is an error, not a reason to look elsewhere.
 *  3. bulig.config.json in the working directory.
 *  4. ~/.bulig/config.json.
 * Nothing set: 3 and 4, as before.
 */
export function findConfigFile(cwd: string, home: string, env: Env = process.env): string | undefined {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (dir) {
    const credential = join(dir, 'config');
    try {
      if (lstatSync(credential).isFile()) return credential;
    } catch {
      // no such credential: look further
    }
  }
  if (env.BULIG_CONFIG) {
    const file = resolve(cwd, env.BULIG_CONFIG);
    let st;
    try {
      st = lstatSync(file);
    } catch {
      throw new ConfigError(`BULIG_CONFIG names ${file}, which does not exist.`);
    }
    if (!st.isFile()) throw new ConfigError(`BULIG_CONFIG names ${file}, which is not a regular file.`);
    if (st.mode & 0o077) throw new ConfigError(`BULIG_CONFIG names ${file}, which can be read or written by its group or by anyone. Make it readable by its owner only (chmod 600).`);
    return file;
  }
  return [join(cwd, 'bulig.config.json'), join(home, '.bulig', 'config.json')].find((p) => existsSync(p));
}

/** A key from the file as it can be shown on one line of a terminal: quoted, with control, format and line-separator characters escaped. */
const shownKey = (key: string): string =>
  JSON.stringify(key).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => c.split('').map((u) => `\\u${u.charCodeAt(0).toString(16).padStart(4, '0')}`).join(''));

/**
 * What to say about top-level keys the schema does not know, which it drops: a typo such as `pluginconfig` would otherwise lose every
 * plugin setting without a word. Names the keys, never their values. Undefined when every key is known, or the file is not an object.
 */
function unknownKeysWarning(raw: unknown, path: string): string | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const unknown = Object.keys(raw).filter((k) => !Object.hasOwn(ConfigSchema.shape, k));
  if (!unknown.length) return undefined;
  const what = unknown.length === 1 ? 'an unknown top-level key, which is ignored' : 'unknown top-level keys, which are ignored';
  return `${path} has ${what}: ${unknown.map(shownKey).join(', ')}. The known keys are ${Object.keys(ConfigSchema.shape).join(', ')}.`;
}

/** `warn` is told about unknown top-level keys, before anything in the file can be refused, so a typo behind a refusal is named too. Left out: nothing is said. */
export function loadConfig(cwd: string, home: string, env: Env = process.env, warn?: (message: string) => void): { config: BuligConfig; path: string } {
  const path = findConfigFile(cwd, home, env);
  if (!path) {
    throw new ConfigError(
      `No config found. Looked for ${env.CREDENTIALS_DIRECTORY ? join(env.CREDENTIALS_DIRECTORY, 'config') : '$CREDENTIALS_DIRECTORY/config'}, $BULIG_CONFIG, ${join(cwd, 'bulig.config.json')} and ${join(home, '.bulig', 'config.json')}. ` +
        'Copy bulig.config.example.json and edit it.',
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new ConfigError(`Could not read ${path}: ${(err as Error).message}`);
  }
  const warning = warn && unknownKeysWarning(raw, path);
  if (warning) warn(warning);
  const parsed = ConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || 'config'}: ${i.message}`).join('; ');
    throw new ConfigError(`Bad config ${path}: ${issues}`);
  }
  const c = parsed.data;
  const enabled = c.enabled ?? defaultEnabled(c.pluginConfig ?? {});
  const shipped: readonly string[] = [...BUILTIN_PLUGINS, ...OPT_IN_PLUGINS, ...SERVER_PLUGINS];
  const packs = c.packs ?? {};
  for (const [name, folder] of Object.entries(packs)) {
    if (!/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/.test(name)) throw new ConfigError(`packs: ${JSON.stringify(name)} is not a plugin name (lower-case words joined with dashes).`);
    if (shipped.includes(name)) throw new ConfigError(`packs: "${name}" is the name of a plugin that ships with Bulig. Give the pack another name.`);
    if (!isAbsolute(folder)) throw new ConfigError(`packs: the path of "${name}" must be absolute (start with /), not ${JSON.stringify(folder)}.`);
  }
  const unknown = enabled.filter((n) => !shipped.includes(n) && !Object.hasOwn(packs, n));
  if (unknown.length) throw new ConfigError(`Config enables plugins this CLI does not ship, and "packs" does not name: ${unknown.join(', ')}`);
  // The canaries the unit was given join the list the config writes under worker-claude-code, the one every door is given a copy of.
  const planted = credentialCanaries(env).all;
  let pluginConfig = c.pluginConfig ?? {};
  if (planted.length) {
    const own = pluginConfig['worker-claude-code'];
    pluginConfig = { ...pluginConfig, 'worker-claude-code': { ...own, canaries: [...new Set([...canariesOf(own, 'worker-claude-code'), ...planted])] } };
  }
  return {
    path,
    config: {
      store: c.store ?? { kind: 'sqlite' },
      dbPath: expand(c.dbPath ?? defaultDbPath(home), home, dirname(path)),
      enabled,
      grants: c.grants ?? {},
      pluginConfig,
      eventCapabilities: c.eventCapabilities ?? {},
      ...(c.packs && { packs }),
      ...(c.lease && { lease: c.lease }),
    },
  };
}
