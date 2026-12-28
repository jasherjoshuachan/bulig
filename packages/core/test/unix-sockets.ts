import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A unix socket path is limited to about 104 bytes on macOS, where os.tmpdir() is long, so there a socket folder goes under /tmp.
 * Elsewhere it goes in os.tmpdir(): a sandbox may refuse writes to /tmp itself. */
export const socketDir = (prefix: string): string => mkdtempSync(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), prefix));

/** For `it.skipIf`: true when this machine refuses unix sockets, as Claude Code's sandbox on Linux does. Set by the setup below. */
export const noUnixSockets = process.env.BULIG_TEST_NO_UNIX_SOCKETS === '1';

/** Vitest global setup: try one socket. Only EPERM skips the socket tests, it is said once per run, and in CI it is a failure. */
export default async function setup(): Promise<void> {
  delete process.env.BULIG_TEST_NO_UNIX_SOCKETS; // only the try below may set it
  let dir: string | undefined;
  const server = createServer();
  try {
    dir = socketDir('bgp-');
    const path = join(dir, 's');
    await new Promise<void>((ok, no) => server.once('error', no).listen(path, ok));
    await new Promise<void>((ok) => server.close(() => ok()));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    if (process.env.CI) throw new Error('unix sockets are refused here, and in CI the control socket tests must run', { cause: e });
    process.env.BULIG_TEST_NO_UNIX_SOCKETS = '1';
    console.warn('[bulig] control socket tests skipped: this machine refuses unix sockets (a sandbox does that)');
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
}
