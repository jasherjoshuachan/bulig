import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createKernel } from '@bulig/core';
import { definePlugin, type BuligEvent } from '@bulig/plugin-sdk';
import liveCheck, { privateV4, privateV6, refuseUrl } from '../src/index.ts';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const ANSWERS = ['deploy.done', 'deploy.failed', 'live.passed', 'live.failed'];
const SHA = 'ab'.repeat(20);

type Handler = (req: IncomingMessage, res: ServerResponse, hit: number) => void;
/** A local server. `hits` counts requests per path; `seen` keeps their headers. */
async function serve(handler: Handler) {
  const hits = new Map<string, number>();
  const seen: IncomingMessage['headers'][] = [];
  const sockets = new Set<import('node:net').Socket>();
  const server: Server = createServer((req, res) => {
    const n = (hits.get(req.url ?? '') ?? 0) + 1;
    hits.set(req.url ?? '', n);
    seen.push(req.headers);
    handler(req, res, n);
  });
  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(
    () =>
      new Promise<void>((r) => {
        for (const s of sockets) s.destroy();
        server.close(() => r());
      }),
  );
  return { base, hits, seen, sockets };
}

async function setup(config: Record<string, unknown> = { allowPrivateHosts: true }) {
  const root = mkdtempSync(join(tmpdir(), 'bulig-live-'));
  // Remove the folder even when createKernel or start() throws (the config test expects a throw).
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const seen: BuligEvent[] = [];
  let fire: (type: string, payload: unknown, jobId?: string) => void = () => {};
  const driver = definePlugin({
    manifest: { name: 'driver', version: '0.1.0', sdk: '1', description: 'test driver', subscribes: ANSWERS, emits: ['deploy.requested', 'live.requested'], needs: [] },
    register(ctx) {
      for (const t of ANSWERS) ctx.on(t, (e) => void seen.push(e));
      fire = (type, payload, jobId) => ctx.emit(type, payload, jobId);
    },
  });
  const k = createKernel({
    dbPath: join(root, 'db.sqlite'),
    plugins: [liveCheck, driver],
    enabled: ['live-check', 'driver'],
    grants: { 'live-check': ['net.http'], driver: [] },
    pluginConfig: { 'live-check': config },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  });
  await k.start();
  let stopped = false;
  cleanups.push(async () => {
    if (!stopped) await k.stop();
  });
  const job = await k.jobs.create({ repo: root, title: 'x' });
  const waitFor = async (type: string, ms = 10_000) => {
    const end = Date.now() + ms;
    for (;;) {
      const hit = seen.find((e) => e.type === type);
      if (hit) return hit;
      if (Date.now() > end) throw new Error(`timed out waiting for ${type}; saw ${seen.map((e) => e.type)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const stop = async () => {
    stopped = true;
    await k.stop();
  };
  return { k, job, seen, fire: (t: string, p: unknown) => fire(t, p, job.id), waitFor, stop };
}

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting for a condition');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const live = (checks: unknown[], over: Record<string, unknown> = {}) => ({ sha: SHA, checks, settleMs: 0, attempts: 3, retryDelayMs: 5, ...over });

describe('which URLs may be fetched', () => {
  it('refuses loopback, private, link-local, shared and reserved address literals, and loopback names', () => {
    for (const u of [
      'http://127.0.0.1/', 'http://127.8.9.10/', 'http://10.0.0.1/', 'http://172.16.0.1/', 'http://172.31.255.255/', 'http://192.168.1.1/',
      'http://169.254.169.254/latest/meta-data/', 'http://100.64.0.1/', 'http://100.127.255.255/', 'http://0.0.0.0/', 'http://224.0.0.1/', // scan-forbidden: allow-addresses (range edges and well-known targets, not hosts)
      'http://[::1]/', 'http://[::]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:10.0.0.1]/', 'http://[fd00::1]/', 'http://[fe80::1]/',
      'http://localhost/', 'http://LOCALHOST./', 'http://api.localhost/', 'http://2130706433/', 'http://0x7f.1/', 'http://017700000001/',
    ]) {
      expect(refuseUrl(u), u).toBeDefined();
    }
  });

  it('lets public addresses and names through, and private ones only with allowPrivateHosts', () => {
    for (const u of ['https://example.com/', 'http://192.0.2.10/', 'http://198.51.100.7/', 'http://203.0.113.5/', 'https://[2001:db8::1]/']) {
      expect(refuseUrl(u), u).toBeUndefined();
    }
    expect(refuseUrl('http://127.0.0.1:8080/', true)).toBeUndefined();
  });

  it('refuses a user or password in the URL, other schemes, and junk, even with allowPrivateHosts', () => {
    expect(refuseUrl('https://user:pw@example.com/', true)).toMatch(/user or password/);
    expect(refuseUrl('https://user@example.com/', true)).toMatch(/user or password/);
    expect(refuseUrl('file:///etc/passwd', true)).toMatch(/only http and https/);
    expect(refuseUrl('ftp://example.com/', true)).toMatch(/only http and https/);
    expect(refuseUrl('not a url', true)).toMatch(/not a URL/);
    expect(refuseUrl(undefined, true)).toMatch(/no URL/);
  });

  it('classifies the edges of each range', () => {
    expect([privateV4('100.63.255.255'), privateV4('100.64.0.0'), privateV4('172.15.255.255'), privateV4('172.16.0.0')]).toEqual([false, true, false, true]); // scan-forbidden: allow-addresses (range edges and well-known targets, not hosts)
    expect([privateV6('2001:db8::1'), privateV6('fc00::'), privateV6('febf::1'), privateV6('fec0::1'), privateV6('ff02::1')]).toEqual([false, true, true, true, true]);
    // NAT64 and 6to4 with a loopback or private address inside, and with a documentation one.
    expect([privateV6('64:ff9b::7f00:1'), privateV6('64:ff9b::c000:20a'), privateV6('2002:a00:1::1'), privateV6('2002:c000:20a::1')]).toEqual([true, false, true, false]); // scan-forbidden: allow-addresses (prefix forms, not hosts)
    expect(refuseUrl('http://[64:ff9b::127.0.0.1]/')).toBeDefined();
  });
});

describe('live.requested', () => {
  it('passes when every check answers the expected status and text', async () => {
    const s = await serve((req, res) => res.end(req.url === '/' ? '<h1>Welcome</h1>' : 'ok'));
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, expectText: 'Welcome', timeoutMs: 2000 }, { url: `${s.base}/health`, expectStatus: 200, timeoutMs: 2000 }]));
    const passed = await h.waitFor('live.passed');
    expect(passed.payload).toEqual({ results: [{ url: `${s.base}/`, status: 200, ms: expect.any(Number) }, { url: `${s.base}/health`, status: 200, ms: expect.any(Number) }] });
  });

  it('sends no-cache and no cookies', async () => {
    const s = await serve((_req, res) => res.end('ok'));
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 2000 }]));
    await h.waitFor('live.passed');
    expect(s.seen[0]!['cache-control']).toBe('no-cache');
    expect(s.seen[0]!.cookie).toBeUndefined();
    expect(s.seen[0]!.authorization).toBeUndefined();
  });

  it('counts a check as failing only after every try failed, retryDelayMs apart', async () => {
    const s = await serve((_req, res) => {
      res.statusCode = 500;
      res.end('down');
    });
    const h = await setup();
    const t0 = Date.now();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 2000 }], { attempts: 3, retryDelayMs: 60 }));
    const failed = await h.waitFor('live.failed');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(120);
    expect(s.hits.get('/')).toBe(3);
    expect(failed.payload).toEqual({
      kind: 'failing',
      reason: expect.stringMatching(/1 of 1 checks failing after 3 tries each: .*answered 500, expected 200/),
      results: [{ url: `${s.base}/`, status: 500, ms: expect.any(Number), error: 'answered 500, expected 200' }],
    });
  });

  it('passes a check that fails once and then answers', async () => {
    const s = await serve((_req, res, n) => {
      res.statusCode = n === 1 ? 503 : 200;
      res.end('ok');
    });
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 2000 }]));
    await h.waitFor('live.passed');
    expect(s.hits.get('/')).toBe(2);
  });

  it('reports missing text', async () => {
    const s = await serve((_req, res) => res.end('<h1>Oops</h1>'));
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, expectText: 'Welcome', timeoutMs: 2000 }], { attempts: 1 }));
    const failed = await h.waitFor('live.failed');
    expect((failed.payload as { results: unknown[] }).results).toEqual([{ url: `${s.base}/`, status: 200, ms: expect.any(Number), missingText: true }]);
  });

  it('never follows a redirect: a 301 is a status like any other', async () => {
    const s = await serve((req, res) => {
      if (req.url === '/') {
        res.statusCode = 301;
        res.setHeader('location', '/elsewhere');
        return res.end();
      }
      res.end('Welcome');
    });
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 2000 }], { attempts: 1 }));
    const failed = await h.waitFor('live.failed');
    expect((failed.payload as { results: { status: number }[] }).results[0]!.status).toBe(301);
    expect(s.hits.get('/elsewhere')).toBeUndefined();

    const h2 = await setup();
    h2.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 301, timeoutMs: 2000 }], { attempts: 1 }));
    await h2.waitFor('live.passed');
    expect(s.hits.get('/elsewhere')).toBeUndefined();
  });

  it('reads at most 1 MB of the body: text past that does not count', async () => {
    const s = await serve((_req, res) => {
      res.write('x'.repeat(1024 * 1024));
      res.end('Welcome');
    });
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, expectText: 'Welcome', timeoutMs: 5000 }], { attempts: 1 }));
    const failed = await h.waitFor('live.failed');
    expect((failed.payload as { results: { missingText?: true }[] }).results[0]!.missingText).toBe(true);
  });

  it('a refused connection and a timeout are failing checks: the site is not answering', async () => {
    const s = await serve(() => {}); // never answers
    const closed = await serve((_req, res) => res.end());
    const port = new URL(closed.base).port;
    await cleanups.pop()!(); // close it, so its port refuses
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 100 }, { url: `http://127.0.0.1:${port}/`, expectStatus: 200, timeoutMs: 2000 }], { attempts: 2 }));
    const failed = await h.waitFor('live.failed');
    const results = (failed.payload as { kind: string; results: { error?: string }[] });
    expect(results.kind).toBe('failing');
    expect(results.results[0]!.error).toMatch(/timed out after 100 ms/);
    expect(results.results[1]!.error).toMatch(/fetch failed|ECONNREFUSED/);
  });

  it('refuses a private address without allowPrivateHosts, before fetching anything', async () => {
    const s = await serve((_req, res) => res.end('ok'));
    const h = await setup({});
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 2000 }]));
    const failed = await h.waitFor('live.failed');
    expect(failed.payload).toEqual({ kind: 'error', reason: expect.stringMatching(/check URL refused: 127\.0\.0\.1 is not a public address/), results: [] });
    expect(s.hits.size).toBe(0);
  });

  it('refuses more than 5 checks, and out-of-range settings', async () => {
    const h = await setup();
    const c = { url: 'https://example.com/', expectStatus: 200, timeoutMs: 1000 };
    h.fire('live.requested', live([c, c, c, c, c, c]));
    expect(((await h.waitFor('live.failed')).payload as { reason: string }).reason).toMatch(/6 checks; at most 5/);
    const h2 = await setup();
    h2.fire('live.requested', live([c], { attempts: 0 }));
    expect((await h2.waitFor('live.failed')).payload).toMatchObject({ kind: 'error' });
  });

  it('says nothing when the job ends during the settle wait', async () => {
    const s = await serve((_req, res) => res.end('ok'));
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 2000 }], { settleMs: 300 }));
    await quiet(50);
    await h.k.jobs.setStatus(h.job.id, 'cancelled');
    await quiet(400);
    expect(h.seen).toHaveLength(0);
    expect(s.hits.size).toBe(0);
  });

  it('a stop or a job end during the retry delay starts no further try', async () => {
    for (const how of ['stop', 'cancel'] as const) {
      const s = await serve((_req, res, n) => {
        if (n === 1) {
          res.statusCode = 500;
          res.end('down');
        } // later tries would hang
      });
      const h = await setup();
      h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 60_000 }], { retryDelayMs: 300 }));
      await until(() => s.hits.get('/') === 1);
      await quiet(50);
      if (how === 'stop') await h.stop();
      else await h.k.jobs.setStatus(h.job.id, 'cancelled');
      await quiet(400);
      expect(s.hits.get('/'), how).toBe(1);
      expect(h.seen, how).toHaveLength(0);
    }
  });

  it('stop() ends a fetch in flight and leaves no socket open', async () => {
    const s = await serve(() => {}); // never answers
    const h = await setup();
    h.fire('live.requested', live([{ url: `${s.base}/`, expectStatus: 200, timeoutMs: 60_000 }]));
    await until(() => s.sockets.size > 0);
    await h.stop();
    await until(() => s.sockets.size === 0);
    expect(h.seen).toHaveLength(0);
  });
});

describe('deploy.requested (source url)', () => {
  const ask = (h: Awaited<ReturnType<typeof setup>>, url: string, over: Record<string, unknown> = {}) =>
    h.fire('deploy.requested', { source: 'url', url, sha: SHA, deadline: Date.now() + 5000, pollMs: 20, ...over });

  it('waits until the version URL serves the merge commit, then answers done', async () => {
    const s = await serve((_req, res, n) => res.end(JSON.stringify({ commit: n < 3 ? 'cd'.repeat(20) : SHA })));
    const h = await setup();
    ask(h, `${s.base}/version`);
    expect((await h.waitFor('deploy.done')).payload).toEqual({ sha: SHA, deployedSha: SHA, via: 'exact' });
    expect(s.hits.get('/version')).toBe(3);
  });

  it('accepts the first 12 characters of the SHA', async () => {
    const s = await serve((_req, res) => res.end(`build ${SHA.slice(0, 12)}`));
    const h = await setup();
    ask(h, `${s.base}/version`);
    await h.waitFor('deploy.done');
  });

  it('does not take a non-2xx answer that happens to hold the SHA', async () => {
    const s = await serve((_req, res) => {
      res.statusCode = 404;
      res.end(`not found: ${SHA}`);
    });
    const h = await setup();
    ask(h, `${s.base}/version`, { deadline: Date.now() + 100 });
    expect((await h.waitFor('deploy.failed')).payload).toEqual({ kind: 'timeout', reason: expect.stringMatching(/answered 404/) });
  });

  it('times out at the deadline, and a deadline already past gets exactly one read', async () => {
    const s = await serve((_req, res) => res.end('old'));
    const h = await setup();
    ask(h, `${s.base}/version`, { deadline: Date.now() - 1000 });
    expect((await h.waitFor('deploy.failed')).payload).toEqual({ kind: 'timeout', reason: expect.stringMatching(/does not serve abababababab yet/) });
    expect(s.hits.get('/version')).toBe(1);
  });

  it('answers error after three failed reads in a row', async () => {
    const closed = await serve((_req, res) => res.end());
    const url = `${closed.base}/version`;
    await cleanups.pop()!();
    const h = await setup();
    ask(h, url, { deadline: Date.now() + 60_000 });
    expect((await h.waitFor('deploy.failed')).payload).toEqual({ kind: 'error', reason: expect.stringMatching(/3 times in a row/) });
  });

  it('ignores a github-source request: that one belongs to the github plugin', async () => {
    const h = await setup();
    h.fire('deploy.requested', { source: 'github', repoPath: '/x', sha: SHA, environment: 'Production', deadline: Date.now() + 1000, pollMs: 10 });
    await quiet();
    expect(h.seen).toHaveLength(0);
  });

  it('refuses a private version URL without allowPrivateHosts', async () => {
    const h = await setup({});
    ask(h, 'http://10.1.2.3/latest');
    expect((await h.waitFor('deploy.failed')).payload).toEqual({ kind: 'error', reason: expect.stringMatching(/deploy URL refused/) });
  });

  it('stops silently when the job is cancelled', async () => {
    const s = await serve((_req, res) => res.end('old'));
    const h = await setup();
    ask(h, `${s.base}/version`, { deadline: Date.now() + 60_000, pollMs: 30 });
    await until(() => (s.hits.get('/version') ?? 0) >= 2);
    await h.k.jobs.setStatus(h.job.id, 'cancelled');
    const at = s.hits.get('/version')!;
    await quiet(200);
    expect(s.hits.get('/version')!).toBeLessThanOrEqual(at + 1);
    expect(h.seen).toHaveLength(0);
  });
});

describe('config', () => {
  it('refuses an allowPrivateHosts that is not a boolean', async () => {
    await expect(setup({ allowPrivateHosts: 'yes' })).rejects.toThrow(/live-check: allowPrivateHosts/);
  });
});
