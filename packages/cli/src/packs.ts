import { lstatSync, readdirSync, readlinkSync, statSync, type Stats } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateManifest, type Plugin } from '@bulig/plugin-sdk';
import { ConfigError, type BuligConfig } from './config.ts';
import { EVENT_WORDS, PACK_EVENTS, forbiddenEmits, limitPack } from './pack-context.ts';

// Packs (ADR 0021): plugins `serve` loads from a folder outside this repository. A pack is trusted code in the kernel's process, so what is
// checked here is who could have changed it: nobody but root and the user this process runs as.

/** The one file a pack is loaded from. Fixed, so nothing in the pack can point the import somewhere else. */
export const PACK_ENTRY = join('src', 'index.ts');
/** The folder of the Bulig that is running. A pack may link into it for `@bulig/*`: that code already runs in this process. */
const BULIG_ROOT = fileURLToPath(new URL('../../..', import.meta.url)).replace(/\/+$/, '');
/** As many links as Linux follows in one path. */
const MAX_LINKS = 40;

/**
 * What a pack can never be granted (ADR 0021, Decision 5): it drafts, and a person sends, merges and approves. The first three gate events
 * in the kernel. The others are names a plugin checks on itself, and a config that grants them to a pack says something the pack must not do.
 */
const NEVER_FOR_A_PACK = ['approval.grant', 'merge.request', 'revert.request', 'git.push', 'gh.pr'];
const neverForAPack = (cap: string) => NEVER_FOR_A_PACK.includes(cap) || cap.startsWith('channel.send:');

/** Is `path` the folder `dir`, or something in it? Both are absolute, with no links in them. */
export const within = (dir: string, path: string): boolean => {
  const rel = relative(dir, path);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
};

export interface PackCheckOptions {
  /** The folders from `/` down to this one are taken as safe. For tests, whose temp folder is in a world-writable /tmp. Never from config. */
  trustParentsOf?: string;
}

/**
 * Check a pack's folder and return its real path. Throws a ConfigError that names the pack and the first path that is wrong.
 *
 * Checked: every folder on the way from `/` (through links, so the folder a link stands in counts too), and everything in the pack,
 * whatever its name: `node_modules` and dot folders are loadable or change what is loaded. Each file, folder and link must be owned
 * by root or this user, and not writable by group or others. The sticky bit does not help: in /tmp anyone can still make a folder first.
 * A link may stay in the pack, where its target is checked like the rest, or lead into the running Bulig. Any other link is refused.
 */
export function checkPackFolder(name: string, path: string, opts: PackCheckOptions = {}): string {
  const me = process.getuid?.();
  const bad = (what: string): never => {
    throw new ConfigError(`pack "${name}": ${what}`);
  };
  const stat = (p: string): Stats => {
    try {
      return lstatSync(p);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      return bad(code === 'ENOENT' || code === 'ENOTDIR' ? `${p} does not exist.` : `${p} cannot be read (${code ?? 'unknown error'}).`);
    }
  };
  const owned = (p: string, st: Stats): void => {
    if (st.uid !== 0 && st.uid !== me) bad(`${p} belongs to another user (uid ${st.uid}). It must belong to root or to the user bulig runs as.`);
    // A link has no mode of its own; the folder it stands in decides who can change it.
    if (!st.isSymbolicLink() && st.mode & 0o022) bad(`${p} can be written by its group or by anyone. Take that away (chmod go-w).`);
  };
  /** The real path of `p`, link by link, with every folder and link on the way checked except where `safe` says it need not be. */
  const walk = (p: string, safe: (at: string) => boolean): string => {
    let at = '/';
    let links = 0;
    const rest = p.split('/');
    if (!safe(at)) owned(at, stat(at));
    while (rest.length) {
      const part = rest.shift()!;
      if (part === '' || part === '.') continue;
      if (part === '..') {
        at = dirname(at);
        continue;
      }
      const next = join(at, part);
      const st = stat(next);
      if (!safe(next)) owned(next, st);
      if (!st.isSymbolicLink()) {
        at = next;
        continue;
      }
      if (++links > MAX_LINKS) bad(`${p} goes through too many links.`);
      const to = readlinkSync(next);
      if (isAbsolute(to)) at = '/';
      rest.unshift(...to.split('/'));
    }
    return at;
  };

  const trusted = opts.trustParentsOf;
  const parentsOk = (at: string) => trusted !== undefined && within(at, trusted);
  const root = walk(path, parentsOk);
  if (!stat(root).isDirectory()) bad(`${path} is not a folder.`);

  const todo = [root];
  while (todo.length) {
    const dir = todo.pop()!;
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      return bad(`${dir} cannot be read (${(err as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
    }
    for (const n of names) {
      const p = join(dir, n);
      const st = stat(p);
      // A socket or a pipe holds no code to load.
      if (!st.isFile() && !st.isDirectory() && !st.isSymbolicLink()) continue;
      owned(p, st);
      if (st.isDirectory()) todo.push(p);
      else if (st.isSymbolicLink()) {
        // The way there is checked too: a link through a folder others can write could be pointed elsewhere between this look and the import.
        const to = walk(isAbsolute(readlinkSync(p)) ? readlinkSync(p) : join(dir, readlinkSync(p)), (at) => parentsOk(at) || within(at, BULIG_ROOT) || within(BULIG_ROOT, at));
        if (!within(root, to) && !within(BULIG_ROOT, to)) bad(`${p} is a link out of the pack, to ${to}. Copy what it needs into the pack. Only a link into the Bulig that runs is allowed.`);
      }
    }
  }
  return root;
}

/**
 * The packs `enabled` lists, checked and imported. Only `serve` calls this: importing runs the pack's code. The caller's process must have
 * tsx registered (bin/bulig.mjs does), since the entry is TypeScript. `repos` is the parsed packRepos: the packs work on those and no other
 * (pack-context.ts). Every error is a ConfigError that starts with the pack's name.
 */
export async function loadPacks(config: Pick<BuligConfig, 'packs' | 'enabled' | 'grants'>, opts: PackCheckOptions & { repos: readonly string[]; home: string }): Promise<Plugin[]> {
  const out: Plugin[] = [];
  for (const [name, path] of Object.entries(config.packs ?? {})) {
    if (!config.enabled.includes(name)) continue;
    const fail = (what: string): never => {
      throw new ConfigError(`pack "${name}": ${what}`);
    };
    const over = (config.grants[name] ?? []).filter(neverForAPack);
    if (over.length) fail(`the config grants it ${over.join(', ')}. A pack may draft; it may not send, push, merge or approve. Take that out of grants["${name}"].`);
    if (EVENT_WORDS.includes(name)) fail(`Bulig's own events start with "${name}.", and a pack may emit events under its own name. Give it another name.`);
    const entry = join(checkPackFolder(name, path, opts), PACK_ENTRY);
    if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) {
      fail(`it has no ${entry}. A pack's plugin is the default export of that file.`);
    }
    let plugin: Plugin | undefined;
    try {
      plugin = ((await import(/* @vite-ignore */ pathToFileURL(entry).href)) as { default?: Plugin }).default;
    } catch (err) {
      fail(`${entry} could not be loaded: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (typeof plugin?.register !== 'function') return fail(`the default export of ${entry} is not a plugin. (Its package.json must say "type": "module".)`);
    const parsed = validateManifest(plugin.manifest);
    if (!parsed.ok) return fail(`its manifest is not valid: ${parsed.issues.map((i) => `${i.path || 'manifest'}: ${i.message}`).join('; ')}`);
    // The key is what the config grants to. A pack that calls itself something else would take another plugin's name and grants.
    if (parsed.manifest.name !== name) fail(`its manifest says the name is "${parsed.manifest.name}". The name under "packs" must be the same.`);
    const emits = forbiddenEmits(name, parsed.manifest.emits);
    if (emits.length) fail(`its manifest emits ${emits.join(', ')}. A pack may emit ${PACK_EVENTS.join(', ')}, and events under its own name (${name}.*).`);
    out.push(limitPack(name, { manifest: parsed.manifest, register: (ctx) => plugin.register(ctx), stop: () => plugin.stop?.() }, parsed.manifest.emits, opts.repos, opts.home));
  }
  return out;
}
