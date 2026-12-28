import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Vitest global setup: the tests run real git, so they must not depend on who runs them. A sandbox sets GIT_SSH_COMMAND and GIT_CONFIG_*,
 * which win over the config a test plants, and may refuse to let git read ~/.gitconfig, which ends every fetch and push. So the test
 * processes, which start after this and inherit its environment, get no GIT_* variables and an empty home folder.
 * The opt-in live tests are the exception: they check the real claude CLI on this machine, with its own logins, so nothing changes.
 */
export default function setup(): (() => void) | undefined {
  if (process.env.BULIG_LIVE_NPM || process.env.BULIG_LIVE_REPO) return undefined;
  for (const k of Object.keys(process.env)) if (k.startsWith('GIT_')) delete process.env[k];
  delete process.env.XDG_CONFIG_HOME; // git reads $XDG_CONFIG_HOME/git/config too
  const home = mkdtempSync(join(tmpdir(), 'bulig-home-'));
  process.env.HOME = home;
  return () => rmSync(home, { recursive: true, force: true });
}
