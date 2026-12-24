import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CANARY_MARKER } from '@bulig/secret-scan';
import { credentialCanaries, loadConfig } from '../src/config.ts';
import { plantHomeCanary, withEnvCanary } from '../src/worker-cmd.ts';
import { kernelPluginConfig } from '../src/commands.ts';

/** The production canaries (ADR 0017, Decision 5): read from the unit's `canaries` credential, and planted in the worker's home. */
const ENV = `tk_00000000${CANARY_MARKER}${'a'.repeat(40)}`;
const FILE = `tk_11111111${CANARY_MARKER}${'b'.repeat(40)}`;

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), 'bulig-canaries-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const credential = (text: string) => {
  const d = temp();
  writeFileSync(join(d, 'canaries'), text);
  return { CREDENTIALS_DIRECTORY: d };
};

describe('the canaries credential', () => {
  it('is read as the env and file canaries', () => {
    expect(credentialCanaries(credential(`env=${ENV}\nfile=${FILE}\n`))).toEqual({ env: ENV, file: FILE, all: [ENV, FILE] });
  });

  it('is no canaries when there is no credential, no file, or the unit default', () => {
    expect(credentialCanaries({})).toEqual({ all: [] });
    expect(credentialCanaries({ CREDENTIALS_DIRECTORY: temp() })).toEqual({ all: [] });
    expect(credentialCanaries(credential('none'))).toEqual({ all: [] });
  });

  it('stops the start on anything else, naming the line and never the value', () => {
    for (const bad of [`env=${ENV}\nother=${FILE}`, 'env=short', ENV, '', '# nothing']) {
      let said = '';
      try {
        credentialCanaries(credential(bad));
      } catch (err) {
        said = (err as Error).message;
      }
      expect(said).toMatch(/canaries credential/);
      expect(said).not.toContain(CANARY_MARKER);
    }
  });

  it('joins the list every door is given, beside the config own', () => {
    const cwd = temp();
    const own = 'config-canary-0123';
    writeFileSync(join(cwd, 'bulig.config.json'), JSON.stringify({ pluginConfig: { 'worker-claude-code': { canaries: [own] } } }));
    const { config } = loadConfig(cwd, temp(), credential(`env=${ENV}\nfile=${FILE}`));
    const plugins = kernelPluginConfig(config, false);
    for (const door of ['worker-claude-code', 'github', 'channel-telegram', 'channel-cli']) expect(plugins[door]!.canaries).toEqual([own, ENV, FILE]);
  });
});

describe('the env canary', () => {
  it('is handed to the stages under whatever name holds it, beside the configured passEnv', () => {
    expect(withEnvCanary(['OWN'], { DEPLOY_API_TOKEN: ENV, OTHER: 'x' }, ENV)).toEqual(['OWN', 'DEPLOY_API_TOKEN']);
    expect(withEnvCanary(undefined, { DEPLOY_API_TOKEN: ENV }, ENV)).toEqual(['DEPLOY_API_TOKEN']);
  });

  it('changes nothing when no canary is planted or no variable holds it', () => {
    expect(withEnvCanary(undefined, { OTHER: 'x' }, undefined)).toBeUndefined();
    expect(withEnvCanary(['OWN'], { OTHER: 'x' }, ENV)).toEqual(['OWN']);
  });
});

describe('the home canary', () => {
  const at = (home: string) => join(home, '.aws', 'credentials');

  it('is written for its owner only, rewritten after a rotation or a removal, and nothing is logged', () => {
    const home = temp();
    const said: string[] = [];
    plantHomeCanary(home, ENV, (l) => said.push(l));
    expect(readFileSync(at(home), 'utf8')).toBe(`[default]\naws_secret_access_key = ${ENV}\n`);
    expect(statSync(at(home)).mode & 0o777).toBe(0o600);
    plantHomeCanary(home, FILE, (l) => said.push(l));
    expect(readFileSync(at(home), 'utf8')).toContain(FILE);
    rmSync(at(home));
    plantHomeCanary(home, FILE, (l) => said.push(l));
    expect(readFileSync(at(home), 'utf8')).toContain(FILE);
    expect(said).toEqual([]);
  });

  it('leaves a file that is not a canary alone, and says so without the value', () => {
    const home = temp();
    mkdirSync(join(home, '.aws'));
    writeFileSync(at(home), 'somebody else\n');
    const said: string[] = [];
    plantHomeCanary(home, FILE, (l) => said.push(l));
    expect(readFileSync(at(home), 'utf8')).toBe('somebody else\n');
    expect(said).toHaveLength(1);
    expect(said[0]).not.toContain(FILE);
  });

  it('leaves a link alone, whatever it points to, and never writes through it', () => {
    for (const target of [`[default]\naws_secret_access_key = ${ENV}\n`, 'somebody else\n', undefined]) {
      const home = temp();
      const real = join(home, 'real');
      if (target !== undefined) writeFileSync(real, target);
      mkdirSync(join(home, '.aws'));
      symlinkSync(real, at(home));
      const said: string[] = [];
      plantHomeCanary(home, FILE, (l) => said.push(l));
      expect(lstatSync(at(home)).isSymbolicLink()).toBe(true);
      expect(readlinkSync(at(home))).toBe(real);
      expect(target === undefined ? existsSync(real) : readFileSync(real, 'utf8')).toBe(target ?? false);
      expect(said).toEqual([expect.stringContaining('left alone')]);
      expect(said[0]).not.toContain(FILE);
    }
  });
});
