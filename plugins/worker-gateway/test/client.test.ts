import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fileURLToPath } from 'node:url';
import { assertSafeKernelUrl, type RemoteWorkerOptions, startRemoteWorker } from '../src/client.ts';
import { applyPatch, collectChanges, prepareWorkspace, removeWorkspace, resolveBase, WorkspaceError } from '../src/workspace.ts';
import { git as gitSync, makeWorld, sleep, tmp, waitFor } from './support.ts';
import { git, pinGitDir } from '@bulig/git';

describe('assertSafeKernelUrl', () => {
  it.each(['http://127.0.0.1:7431', 'http://localhost:7431', 'http://[::1]:7431', 'http://100.101.102.103:7431', 'http://100.64.0.1', 'http://100.127.255.255', 'http://[fd7a:115c:a1e0::1]:7431', 'https://kernel.example.com'])('allows %s', (url) => { // scan-forbidden: allow-addresses (a Tailscale test address)
    expect(() => assertSafeKernelUrl(url)).not.toThrow();
  });

  it.each(['http://example.com', 'http://203.0.113.5:7431', 'http://100.128.0.1', 'http://100.63.0.1', 'http://192.168.1.10:7431', 'http://box.tail1234.ts.net:7431', 'http://[::ffff:127.0.0.1]:7431', 'ftp://127.0.0.1', 'nonsense'])('refuses %s: a token must not cross an open network in the clear', (url) => { // scan-forbidden: allow-addresses (refusal boundaries)
    expect(() => assertSafeKernelUrl(url)).toThrow();
  });

  // The worker in its own network namespace reaches the kernel at the deploy kit's one gateway address on lo. Only that address, not its range.
  it('allows http to the worker namespace gateway 198.18.74.1', () => {
    expect(() => assertSafeKernelUrl('http://198.18.74.1:7431')).not.toThrow();
  });

  it.each(['http://198.18.74.2:7431', 'http://198.18.0.1:7431', 'http://198.19.74.1:7431', 'http://[::ffff:198.18.74.1]:7431'])('refuses %s: only the one gateway address counts as this machine', (url) => {
    expect(() => assertSafeKernelUrl(url)).toThrow();
  });
});

describe('assertSafeKernelUrl, named hosts', () => {
  it('a name is accepted over plain http only when it is listed', () => {
    expect(() => assertSafeKernelUrl('http://box.tail1234.ts.net:7431')).toThrow(/--allow-http-host/);
    expect(() => assertSafeKernelUrl('http://box.tail1234.ts.net:7431', ['other.ts.net'])).toThrow();
    expect(() => assertSafeKernelUrl('http://Box.Tail1234.ts.net:7431', ['box.tail1234.ts.net'])).not.toThrow();
  });
});

describe('workspace transfer', () => {
  const header = (path: string) => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;

  it('refuses paths that climb out, start at the root, or reach .git', async () => {
    const w = makeWorld();
    for (const path of ['../escape.txt', 'a/../../escape.txt', '.git/hooks/pre-commit', 'sub/.GIT/config']) {
      await expect(applyPatch(w.clone, Buffer.from(header(path))), path).rejects.toThrow(WorkspaceError);
    }
    expect(existsSync(join(w.clone, '..', 'escape.txt'))).toBe(false);
  });

  describe('symlinks and submodules, however the patch spells them', () => {
    const SHA = '0123456789abcdef0123456789abcdef01234567';
    const blob = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
    const link = (mode: string) => `diff --git a/evil b/evil\nnew file mode ${mode}\nindex 0000000..${blob}\n--- /dev/null\n+++ b/evil\n@@ -0,0 +1 @@\n+/etc/passwd\n\\ No newline at end of file\n`;
    const patches: [string, string][] = [
      ['plain 120000', link('120000')],
      ['octal with a leading zero (0120000), which git reads as the same mode', link('0120000')],
      ['extra spaces (new file mode  120000)', link(' 120000')],
      ['more leading zeros', link('00120000')],
      ['a mode change of a tracked file to a symlink', 'diff --git a/README.md b/README.md\nold mode 100644\nnew mode 120000\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-hi\n+/etc/passwd\n\\ No newline at end of file\n'],
      ['a gitlink (submodule)', `diff --git a/sub b/sub\nnew file mode 160000\nindex 0000000..${SHA}\n--- /dev/null\n+++ b/sub\n@@ -0,0 +1 @@\n+Subproject commit ${SHA}\n`],
      ['a gitlink with a leading zero', `diff --git a/sub b/sub\nnew file mode 0160000\nindex 0000000..${SHA}\n--- /dev/null\n+++ b/sub\n@@ -0,0 +1 @@\n+Subproject commit ${SHA}\n`],
    ];

    it.each(patches)('refuses %s and writes nothing', async (_name, patch) => {
      const w = makeWorld();
      await expect(applyPatch(w.clone, Buffer.from(patch))).rejects.toThrow(WorkspaceError);
      expect(() => lstatSync(join(w.clone, 'evil'))).toThrow();
      expect(() => lstatSync(join(w.clone, 'sub'))).toThrow();
      expect(gitSync(w.clone, 'status', '--porcelain')).toBe('');
      expect(readFileSync(join(w.clone, 'README.md'), 'utf8')).toBe('hi\n');
    });

    it('a symlink that is already in the repository does not stop an ordinary patch', async () => {
      const w = makeWorld();
      symlinkSync('README.md', join(w.clone, 'existing-link'));
      gitSync(w.clone, 'add', '-A');
      gitSync(w.clone, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'a link that was already here');
      await applyPatch(w.clone, Buffer.from(header('src/ok.txt')));
      expect(existsSync(join(w.clone, 'src/ok.txt'))).toBe(true);
      expect(lstatSync(join(w.clone, 'existing-link')).isSymbolicLink()).toBe(true);
    });

    it('even if a link got past the checks, the real apply writes a plain file, never a link (core.symlinks=false)', async () => {
      // Drives git the way applyPatch's last step does, with a patch the checks above would have stopped.
      const w = makeWorld();
      const r = await git(w.clone, ['-c', 'core.symlinks=false', 'apply', '--binary', '-'], { input: Buffer.from(link('120000')) });
      expect(r.code).toBe(0);
      expect(lstatSync(join(w.clone, 'evil')).isSymbolicLink()).toBe(false);
    });
  });

  it('applies a good patch, all or nothing', async () => {
    const w = makeWorld();
    const good = header('src/a.txt');
    await applyPatch(w.clone, Buffer.from(good));
    expect(existsSync(join(w.clone, 'src/a.txt'))).toBe(true);
    gitSync(w.clone, 'clean', '-fdq');
    // second file fails to apply, so the first must not appear either
    const mixed = good + 'diff --git a/README.md b/README.md\n--- a/README.md\n+++ b/README.md\n@@ -1 +1 @@\n-nothing like this line\n+y\n';
    await expect(applyPatch(w.clone, Buffer.from(mixed))).rejects.toThrow(/did not apply/);
    expect(existsSync(join(w.clone, 'src/a.txt'))).toBe(false);
  });

  it('a worker folder starts from the base, carries the job so far, and returns only what the stage changed', async () => {
    const w = makeWorld();
    const base = await resolveBase(w.repo);
    expect(base).toBe(gitSync(w.repo, 'rev-parse', 'origin/main'));
    const dir = join(tmp(), 'stage');
    await prepareWorkspace(w.clone, dir, base, Buffer.from(header('earlier.txt')));
    expect(existsSync(join(dir, 'earlier.txt'))).toBe(true);
    const pin = await pinGitDir(dir, { repo: w.clone });
    expect(await collectChanges(pin, 1 << 20)).toHaveLength(0); // the job so far is the baseline, not a change
    writeFileSync(join(dir, 'now.txt'), 'new\n');
    const changes = (await collectChanges(pin, 1 << 20)).toString('utf8');
    expect(changes).toContain('now.txt');
    expect(changes).not.toContain('earlier.txt');
    await removeWorkspace(w.clone, dir);
    expect(existsSync(dir)).toBe(false);
    expect(gitSync(w.clone, 'worktree', 'list').split('\n')).toHaveLength(1);
  });

  it('a repository with no origin cannot be worked on remotely, and says why', async () => {
    const w = makeWorld();
    gitSync(w.repo, 'remote', 'remove', 'origin');
    await expect(resolveBase(w.repo)).rejects.toThrow(/no origin/);
  });
});

describe('the worker, against a kernel that is just a script', () => {
  const FAKE = fileURLToPath(new URL('../../../packages/cli/test/fixtures/fake-claude-dev.mjs', import.meta.url));

  /** A fetch that plays the kernel: hands out the given assignment once, then says "nothing", and records what it is sent. */
  function fakeKernel(assignment: Record<string, unknown>) {
    const results: Record<string, unknown>[] = [];
    let handed = false;
    const fetchImpl = (async (url: URL, init: { body: string }) => {
      const path = new URL(url).pathname;
      if (path === '/claim') {
        if (!handed) {
          handed = true;
          return new Response(JSON.stringify(assignment), { status: 200 });
        }
        await sleep(100);
        return new Response(null, { status: 204 });
      }
      if (path === '/result') results.push(JSON.parse(init.body) as Record<string, unknown>);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof fetch;
    return { fetchImpl, results };
  }
  const base = (w: ReturnType<typeof makeWorld>) => gitSync(w.clone, 'rev-parse', 'HEAD');
  const assignment = (w: ReturnType<typeof makeWorld>, over: Record<string, unknown> = {}, request: Record<string, unknown> = {}) => ({
    jobId: 'j', stageId: 'stage-1', attempt: 1, generation: 1, heartbeatMs: 200,
    request: { stage: 'build', prompt: 'You are building', model: 'sonnet', mode: 'edit', ...request },
    workspace: { repo: w.repo, base: base(w) },
    ...over,
  });

  it('removes the folder it made when the workspace could not be prepared, and reports a failed stage', async () => {
    const w = makeWorld();
    // The worktree is added, then the patch is refused: the half-made folder must not be left behind.
    const bad = Buffer.from('this is not a patch\n').toString('base64');
    const k = fakeKernel(assignment(w, { workspace: { repo: w.repo, base: base(w), patch: bad } }));
    const worker = startRemoteWorker({ kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir, claudeBin: FAKE, retryMs: 50, fetch: k.fetchImpl });
    try {
      await waitFor(() => k.results.length === 1, 30_000, 'the failed result');
      expect(k.results[0]).toMatchObject({ stageId: 'stage-1', outcome: 'failed', output: { error: expect.stringContaining('could not prepare the workspace') } });
      await waitFor(() => worker.running() === 0, 30_000, 'the stage to be cleaned up');
      expect(existsSync(join(w.workdir, 'stage-1'))).toBe(false);
      expect(gitSync(w.clone, 'worktree', 'list').split('\n')).toHaveLength(1);
    } finally {
      await worker.stop();
    }
  });

  it('tells the stage its limit once, from timeoutMs or the default', async () => {
    for (const [timeoutMs, said] of [[undefined, '20 minutes'], [120_000, '2 minutes']] as const) {
      const w = makeWorld();
      const k = fakeKernel(assignment(w));
      const logFile = join(w.root, 'args.json');
      const claudeBin = join(w.root, 'claude');
      writeFileSync(claudeBin, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(process.argv));\nconsole.log(JSON.stringify({ type: 'result', result: 'ok' }));\n`, { mode: 0o755 });
      const worker = startRemoteWorker({ kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir, claudeBin, retryMs: 50, fetch: k.fetchImpl, timeoutMs });
      try {
        await waitFor(() => k.results.length === 1, 30_000, 'the result');
      } finally {
        await worker.stop();
      }
      const args = JSON.parse(readFileSync(logFile, 'utf8')) as string[];
      expect(args[args.indexOf('-p') + 1]!.match(/Time limit from Bulig: this stage is stopped after [^,]+/g)).toEqual([`Time limit from Bulig: this stage is stopped after ${said}`]);
    }
  });

  describe('packages are installed before the stage (ADR 0013)', () => {
    /** A repo that has a package.json, a lockfile and an ignored node_modules, and a PATH whose `npm` only writes a marker and makes node_modules. */
    function installWorld(npmBody: string) {
      const w = makeWorld();
      writeFileSync(join(w.clone, 'package.json'), JSON.stringify({ name: 'x', dependencies: { a: '1.0.0' } }));
      writeFileSync(join(w.clone, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'x' }, 'node_modules/a': { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', integrity: `sha512-${'A'.repeat(86)}==` } } }));
      writeFileSync(join(w.clone, '.gitignore'), 'node_modules/\n');
      gitSync(w.clone, 'config', 'user.email', 't@example.com');
      gitSync(w.clone, 'config', 'user.name', 'T');
      gitSync(w.clone, 'add', '-A');
      gitSync(w.clone, 'commit', '-m', 'add package files');
      const bin = join(w.root, 'bin');
      mkdirSync(bin);
      const marker = join(w.root, 'npm-marker');
      writeFileSync(join(bin, 'npm'), `#!/bin/sh\n${npmBody.replaceAll('MARKER', marker)}\n`);
      chmodSync(join(bin, 'npm'), 0o755);
      return { w, marker, env: { PATH: `${bin}:${process.env.PATH}`, HOME: process.env.HOME } as NodeJS.ProcessEnv };
    }
    const run = async (w: ReturnType<typeof makeWorld>, env: NodeJS.ProcessEnv, extra: Record<string, unknown> = {}) => {
      const k = fakeKernel(assignment(w));
      const worker = startRemoteWorker({ kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir, claudeBin: FAKE, retryMs: 50, fetch: k.fetchImpl, env, ...extra });
      try {
        await waitFor(() => k.results.length === 1, 30_000, 'the result');
        return k.results[0]!;
      } finally {
        await worker.stop();
      }
    };

    it('runs npm ci in the stage folder before Claude starts, and the stage still completes', async () => {
      const { w, marker, env } = installWorld('echo "$@ $PWD" > MARKER; mkdir node_modules');
      const result = await run(w, env);
      expect(result).toMatchObject({ outcome: 'completed' });
      const line = readFileSync(marker, 'utf8').trim();
      expect(line).toContain('ci --ignore-scripts --no-audit --no-fund');
      expect(line.endsWith(join('work', 'stage-1'))).toBe(false); // npm runs in its own folder with a copy of the two files, not in the job folder
      expect(existsSync(join(w.workdir, 'stage-1'))).toBe(false); // the stage folder is removed afterwards, node_modules with it
    });

    it('a failed install is only logged: the stage runs anyway', async () => {
      const { w, env } = installWorld('echo "npm ERR! offline" >&2; exit 1');
      expect(await run(w, env)).toMatchObject({ outcome: 'completed' });
    });

    it('installPackages: false runs no npm', async () => {
      const { w, marker, env } = installWorld('echo ran > MARKER');
      expect(await run(w, env, { installPackages: false })).toMatchObject({ outcome: 'completed' });
      expect(existsSync(marker)).toBe(false);
    });
  });

  describe('worktree facts', () => {
    /** A kernel that answers each result with what `answer` says, and records every one it is sent. */
    function kernelAnswering(assignmentBody: Record<string, unknown>, answer: (body: { output: Record<string, unknown> }) => number) {
      const results: { output: Record<string, unknown> }[] = [];
      let handed = false;
      const fetchImpl = (async (url: URL, init: { body: string }) => {
        const path = new URL(url).pathname;
        if (path === '/claim') {
          if (!handed) {
            handed = true;
            return new Response(JSON.stringify(assignmentBody), { status: 200 });
          }
          await sleep(100);
          return new Response(null, { status: 204 });
        }
        if (path !== '/result') return new Response(JSON.stringify({ ok: true }), { status: 200 });
        const body = JSON.parse(init.body) as { output: Record<string, unknown> };
        results.push(body);
        const status = answer(body);
        return new Response(JSON.stringify(status === 200 ? { ok: true } : { error: 'bad request' }), { status });
      }) as unknown as typeof fetch;
      return { fetchImpl, results };
    }
    const start = (w: ReturnType<typeof makeWorld>, fetchImpl: typeof fetch) =>
      startRemoteWorker({ kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir, claudeBin: FAKE, retryMs: 50, fetch: fetchImpl });

    it('the result carries the facts the worker read from its stage folder', async () => {
      const w = makeWorld();
      const k = kernelAnswering(assignment(w), () => 200);
      const worker = start(w, k.fetchImpl);
      try {
        await waitFor(() => k.results.length === 1 && worker.running() === 0, 30_000, 'the result');
        // The build stand-in writes src/multiply.js; the clone has no package.json, so no dependencies.
        expect(k.results[0]!.output.repoFacts).toEqual({ dirs: ['src'], deps: [] });
        expect(k.results).toHaveLength(1);
      } finally {
        await worker.stop();
      }
    });

    it('a kernel from before repoFacts (400 on the unknown field) gets the result once more without them, and takes it', async () => {
      const w = makeWorld();
      const k = kernelAnswering(assignment(w), (body) => ('repoFacts' in body.output ? 400 : 200));
      const worker = start(w, k.fetchImpl);
      try {
        await waitFor(() => k.results.length === 2 && worker.running() === 0, 30_000, 'the second result');
        expect(k.results[0]!.output).toHaveProperty('repoFacts');
        expect(k.results[1]!.output).not.toHaveProperty('repoFacts');
        expect(k.results[1]).toMatchObject({ outcome: 'completed', output: { result: 'Added src/multiply.js' } });
        expect(k.results[1]).toHaveProperty('patch');
      } finally {
        await worker.stop();
      }
    });

    it('a 400 for a result with no facts in it is not sent again', async () => {
      const w = makeWorld();
      const k = kernelAnswering(assignment(w), () => 400);
      const worker = start(w, k.fetchImpl);
      try {
        await waitFor(() => k.results.length === 2 && worker.running() === 0, 30_000, 'both tries');
        await sleep(300);
        expect(k.results).toHaveLength(2); // with facts, then without, then nothing more
      } finally {
        await worker.stop();
      }
    });
  });

  it('does not send a patch larger than the kernel said it would take: the stage is reported failed with that reason', async () => {
    const w = makeWorld();
    const k = fakeKernel(assignment(w, { maxPatchBytes: 100 }));
    const worker = startRemoteWorker({ kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir, claudeBin: FAKE, retryMs: 50, fetch: k.fetchImpl });
    try {
      await waitFor(() => k.results.length === 1, 30_000, 'the result');
      expect(k.results[0]).toMatchObject({ outcome: 'failed', output: { error: expect.stringMatching(/larger than 1 KiB/) } });
      expect(k.results[0]).not.toHaveProperty('patch');
    } finally {
      await worker.stop();
    }
  });

  describe('heartbeats the kernel does not answer with 200', () => {
    const SLOW = fileURLToPath(new URL('./fixtures/fake-claude-slow.mjs', import.meta.url));

    /** A kernel whose heartbeat answer is whatever `heartbeat()` says. */
    function kernel(assignmentBody: Record<string, unknown>, heartbeat: () => number) {
      const results: unknown[] = [];
      let handed = false;
      const fetchImpl = (async (url: URL, init: { body: string }) => {
        const path = new URL(url).pathname;
        if (path === '/claim') {
          if (!handed) {
            handed = true;
            return new Response(JSON.stringify(assignmentBody), { status: 200 });
          }
          await sleep(100);
          return new Response(null, { status: 204 });
        }
        if (path === '/heartbeat') return new Response(JSON.stringify({}), { status: heartbeat() });
        results.push(JSON.parse(init.body));
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }) as unknown as typeof fetch;
      return { fetchImpl, results };
    }
    const make = (w: ReturnType<typeof makeWorld>, k: ReturnType<typeof kernel>, delay: string, marks: string, extra: Partial<RemoteWorkerOptions> = {}) =>
      startRemoteWorker({
        kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir,
        claudeBin: SLOW, passEnv: ['FAKE_BUILD_DELAY_MS', 'FAKE_MARK'], env: { ...process.env, FAKE_BUILD_DELAY_MS: delay, FAKE_MARK: marks },
        lossMs: 1000, retryMs: 50, fetch: k.fetchImpl, ...extra,
      });
    const stage = (w: ReturnType<typeof makeWorld>) => ({
      jobId: 'j', stageId: 'stage-1', attempt: 1, generation: 1, heartbeatMs: 200,
      request: { stage: 'build', prompt: 'You are building', model: 'sonnet', mode: 'edit' },
      workspace: { repo: w.repo, base: gitSync(w.clone, 'rev-parse', 'HEAD') },
    });

    it.each([500, 404, 502])('answers of %i, heartbeat after heartbeat, make the worker stop its Claude and send nothing', async (status) => {
      const w = makeWorld();
      const marks = join(tmp(), 'marks');
      writeFileSync(marks, '');
      // The heartbeat starts before the workspace is made, and a worker that loses contact before its Claude starts never starts it.
      // So the kernel answers 200 until Claude is running, then turns bad: what this proves is that a running Claude is stopped, and
      // that holds however long a loaded machine takes to make the worktree and start a process (it used to race lossMs).
      const k = kernel(stage(w), () => (readFileSync(marks, 'utf8').includes('build') ? status : 200));
      const worker = make(w, k, '600000', marks);
      try {
        await waitFor(() => readFileSync(marks, 'utf8').includes('build'), 60_000, 'Claude to start');
        await waitFor(() => worker.running() === 0, 30_000, 'the worker to give the stage up');
        expect(k.results).toEqual([]);
        expect(existsSync(join(w.workdir, 'stage-1'))).toBe(false);
      } finally {
        await worker.stop();
      }
    }, 120_000); // its own waits add up to 90 s (Claude start, then give up), past the 60 s default

    it('answers that are bad from the first heartbeat, while the worktree is still being made, stop the stage before Claude starts and send nothing', async () => {
      const w = makeWorld();
      // The stage's base is a commit the worker's clone does not have yet, so making the worktree starts with a fetch. The clone's
      // upload-pack is a script that holds that fetch until the test lets it go, so the worker gives the stage up (lossMs) while it is
      // still preparing it, however fast or slow the machine is.
      writeFileSync(join(w.repo, 'later.txt'), 'later\n');
      gitSync(w.repo, 'add', '-A');
      gitSync(w.repo, 'commit', '-qm', 'later');
      gitSync(w.repo, 'push', '-q', 'origin', 'main');
      const later = gitSync(w.repo, 'rev-parse', 'HEAD');
      const gate = tmp();
      const held = join(gate, 'held');
      const release = join(gate, 'release');
      const pack = join(gate, 'upload-pack.sh');
      // Polls for the release file, and gives up after 60 s so a failed test does not leave it behind.
      writeFileSync(pack, `#!/bin/sh\n: > "${held}"\ni=0\nwhile [ ! -e "${release}" ] && [ "$i" -lt 1200 ]; do sleep 0.05; i=$((i + 1)); done\nexec git-upload-pack "$@"\n`, { mode: 0o755 });
      gitSync(w.clone, 'config', 'remote.origin.uploadpack', pack);
      const k = kernel({ ...stage(w), workspace: { repo: w.repo, base: later } }, () => 500);
      const lines: string[] = [];
      let claudeAsked = 0; // the worker reads claudeBin only to start Claude, so any read means it went on to start one
      const worker = startRemoteWorker({
        kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: { [w.repo]: w.clone }, workdir: w.workdir,
        get claudeBin() {
          claudeAsked++;
          return SLOW;
        },
        log: (line) => lines.push(line), lossMs: 1000, retryMs: 50, fetch: k.fetchImpl,
      });
      try {
        await waitFor(() => existsSync(held), 30_000, 'the fetch for the base to start');
        await waitFor(() => lines.some((l) => l.includes('stopped: the kernel keeps answering 500 to heartbeats')), 30_000, 'the worker to give the stage up');
        writeFileSync(release, '');
        await waitFor(() => worker.running() === 0, 30_000, 'the stage to be cleaned up');
        expect(claudeAsked).toBe(0);
        expect(k.results).toEqual([]);
        expect(existsSync(join(w.workdir, 'stage-1'))).toBe(false);
        expect(gitSync(w.clone, 'worktree', 'list').split('\n')).toHaveLength(1);
      } finally {
        writeFileSync(release, '');
        await worker.stop();
      }
    }, 120_000);

    it('gives up after the silence limit the kernel sent with the stage, when none is set here', async () => {
      const w = makeWorld();
      const marks = join(tmp(), 'marks');
      writeFileSync(marks, '');
      const k = kernel({ ...stage(w), heartbeatTimeoutMs: 1000 }, () => (readFileSync(marks, 'utf8').includes('build') ? 500 : 200));
      const worker = make(w, k, '600000', marks, { lossMs: undefined });
      try {
        await waitFor(() => readFileSync(marks, 'utf8').includes('build'), 60_000, 'Claude to start');
        // Under the 30 s default, so only the kernel's own limit can end it in time.
        await waitFor(() => worker.running() === 0, 20_000, 'the worker to give the stage up');
        expect(k.results).toEqual([]);
      } finally {
        await worker.stop();
      }
    }, 120_000);

    it('keeps the stage past the 30 s default when the kernel sent a longer limit, and gives it up past that limit', async () => {
      const w = makeWorld();
      const marks = join(tmp(), 'marks');
      writeFileSync(marks, '');
      let missed = 0;
      const k = kernel({ ...stage(w), heartbeatTimeoutMs: 120_000 }, () => (readFileSync(marks, 'utf8').includes('build') ? (missed++, 500) : 200));
      const worker = make(w, k, '600000', marks, { lossMs: undefined });
      const real = Date.now;
      let ahead = 0;
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => real() + ahead);
      const misses = async (n: number) => {
        const from = missed;
        await waitFor(() => missed >= from + n || worker.running() === 0, 20_000, 'more unanswered heartbeats');
      };
      try {
        await waitFor(() => missed > 0, 60_000, 'Claude to start');
        ahead = 45_000; // the machine froze for 45 s
        await misses(4);
        expect(worker.running()).toBe(1);
        ahead = 130_000;
        await waitFor(() => worker.running() === 0, 20_000, 'the worker to give the stage up');
        expect(k.results).toEqual([]);
      } finally {
        clock.mockRestore();
        await worker.stop();
      }
    }, 120_000);

    it('control: 200 answers keep the run going and its result is sent', async () => {
      const w = makeWorld();
      const marks = join(tmp(), 'marks');
      writeFileSync(marks, '');
      const k = kernel(stage(w), () => 200);
      const worker = make(w, k, '2500', marks); // longer than lossMs
      try {
        await waitFor(() => k.results.length === 1, 60_000, 'the result');
        expect(k.results[0]).toMatchObject({ outcome: 'completed' });
      } finally {
        await worker.stop();
      }
    }, 120_000);
  });
});

describe('the upgrade warning at start (ADR 0017 step 9)', () => {
  it.each([
    ['project,local', 1],
    ['user', 0],
  ])('extraArgs --setting-sources %s: %i line(s) say it is ignored', async (sources, lines) => {
    const said: string[] = [];
    const worker = startRemoteWorker({
      kernelUrl: 'http://127.0.0.1:1', workerId: 'mac', token: 'mac-token-0123456789abcdef', slots: 1, repos: {}, workdir: tmp(), claudeBin: 'unused',
      extraArgs: ['--setting-sources', sources], log: (line) => said.push(line), retryMs: 50, fetch: () => Promise.reject(new Error('no kernel here')),
    });
    await worker.stop();
    expect(said.filter((l) => l.includes(`--setting-sources ${sources}, which is ignored`))).toHaveLength(lines);
  });
});
