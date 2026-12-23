import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CredentialProxy, Login } from '../src/proxy.ts';

// The constant-time compare is checked by watching node:crypto's timingSafeEqual: the proxy must call it for every token it checks.
const spy = vi.hoisted(() => ({ calls: 0 }));
vi.mock('node:crypto', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:crypto')>();
  return {
    ...real,
    timingSafeEqual: (a: NodeJS.ArrayBufferView, b: NodeJS.ArrayBufferView) => {
      spy.calls++;
      return real.timingSafeEqual(a, b);
    },
  };
});

const { betaFor, loginOf, newRunToken, proxiedEnv, sameToken, startCredentialProxy, OAUTH_BETA } = await import('../src/proxy.ts');

// Values made at run time: nothing token-shaped is written in this file.
const REAL = `real-login-${Math.random().toString(36).slice(2)}-${Date.now()}`;
const HEADER_SECRET = `header-value-${Math.random().toString(36).slice(2)}`;

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A fake model API: records what it got and answers what `reply` says (200 and a small JSON by default). */
async function fakeUpstream(reply?: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (reply) return void reply(req, res);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  cleanups.push(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  return { url, seen };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function proxyFor(upstream: string, extra: { login?: Login; ttlMs?: number; maxBodyBytes?: number; now?: () => number } = {}) {
  const token = newRunToken();
  const lines: string[] = [];
  const proxy: CredentialProxy = await startCredentialProxy({ login: extra.login ?? { kind: 'oauth', value: REAL }, token, upstream, ttlMs: extra.ttlMs ?? 60_000, maxBodyBytes: extra.maxBodyBytes, log: (l) => lines.push(l), now: extra.now });
  cleanups.push(() => proxy.close());
  return { proxy, token, lines };
}

/** One request with node's http client (fetch would refuse some of the headers and methods these tests need). */
function send(url: string, opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string | Buffer } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(opts.path ?? '/v1/messages', url);
    const req = http.request(u, { method: opts.method ?? 'POST', headers: opts.headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(opts.body);
  });
}
const bearer = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });

describe('the per-run credential proxy', () => {
  it('listens on 127.0.0.1 only, on a port the OS picks', async () => {
    const up = await fakeUpstream();
    const { proxy } = await proxyFor(up.url);
    expect(proxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
  });

  it('forwards a request with the run token, with the real login in its place, and answers what the upstream answered', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url);
    const r = await send(proxy.url, { path: '/v1/messages?beta=true', headers: { ...bearer(token), 'anthropic-beta': 'claude-code-20250219' }, body: '{"model":"m"}' });
    expect(r.status).toBe(200);
    expect(r.body).toBe('{"ok":true}');
    expect(up.seen).toHaveLength(1);
    expect(up.seen[0]!.url).toBe('/v1/messages?beta=true');
    expect(up.seen[0]!.headers.authorization).toBe(`Bearer ${REAL}`);
    expect(up.seen[0]!.headers['anthropic-beta']).toBe(`claude-code-20250219,${OAUTH_BETA}`);
    expect(up.seen[0]!.body).toBe('{"model":"m"}');
    expect(JSON.stringify(up.seen[0]!.headers)).not.toContain(token);
  });

  it('refuses a wrong, missing or non-Bearer token with 401 and forwards nothing', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url);
    expect((await send(proxy.url, { headers: bearer(newRunToken()), body: '{}' })).status).toBe(401);
    expect((await send(proxy.url, { headers: bearer(`${token}x`), body: '{}' })).status).toBe(401);
    expect((await send(proxy.url, { headers: bearer(token.slice(0, -1)), body: '{}' })).status).toBe(401);
    expect((await send(proxy.url, { headers: { 'content-type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await send(proxy.url, { headers: { 'x-api-key': token }, body: '{}' })).status).toBe(401);
    expect((await send(proxy.url, { headers: { authorization: token }, body: '{}' })).status).toBe(401);
    // The real login is no key to the proxy either: only the run token is.
    expect((await send(proxy.url, { headers: bearer(REAL), body: '{}' })).status).toBe(401);
    expect(up.seen).toHaveLength(0);
  });

  it('compares the token in constant time (timingSafeEqual) on every check', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url);
    const before = spy.calls;
    await send(proxy.url, { headers: bearer('short'), body: '{}' });
    await send(proxy.url, { headers: bearer(token), body: '{}' });
    expect(spy.calls - before).toBe(2);
    expect(sameToken('a', 'a')).toBe(true);
    expect(sameToken('a', 'ab')).toBe(false);
    expect(sameToken('', 'a')).toBe(false);
  });

  it('refuses the token once revoked, and after close nothing listens', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url);
    expect((await send(proxy.url, { headers: bearer(token), body: '{}' })).status).toBe(200);
    proxy.revoke();
    expect((await send(proxy.url, { headers: bearer(token), body: '{}' })).status).toBe(401);
    expect(up.seen).toHaveLength(1);
    await proxy.close();
    await expect(send(proxy.url, { headers: bearer(token), body: '{}' })).rejects.toThrow(/ECONNREFUSED/);
  });

  /** An upstream that starts an event stream and never ends it; `cut` resolves when the proxy drops its side. */
  async function endlessUpstream() {
    let dropped!: () => void;
    const cut = new Promise<void>((r) => (dropped = r));
    const up = await fakeUpstream((_req, res) => {
      res.on('close', () => dropped());
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {}\n\n');
    });
    return { ...up, cut };
  }

  /** A request held open on its stream: resolves once the first event has arrived. */
  function openStream(url: string, token: string) {
    return new Promise<{ req: http.ClientRequest; ended: Promise<{ complete: boolean }> }>((resolve, reject) => {
      const req = http.request(new URL('/v1/messages', url), { method: 'POST', headers: bearer(token) }, (res) => {
        const ended = new Promise<{ complete: boolean }>((done) => res.on('close', () => done({ complete: res.complete })));
        res.on('error', () => {});
        res.once('data', () => resolve({ req, ended }));
      });
      req.on('error', reject);
      req.end('{}');
    });
  }

  it('revoke cuts an answer that is still streaming, on both sides', async () => {
    const up = await endlessUpstream();
    const { proxy, token } = await proxyFor(up.url);
    const { ended } = await openStream(proxy.url, token);
    proxy.revoke();
    await up.cut;
    expect(await ended).toEqual({ complete: false });
  });

  it('closes the upstream request when the client goes away', async () => {
    const up = await endlessUpstream();
    const { proxy, token } = await proxyFor(up.url);
    const { req } = await openStream(proxy.url, token);
    req.destroy();
    await up.cut;
    // Only that request: the token still works.
    expect((await send(proxy.url, { method: 'HEAD', path: '/' })).status).toBe(200);
  });

  it('refuses the token after its expiry even if nobody revoked it', async () => {
    const up = await fakeUpstream();
    let t = 1_000_000;
    const { proxy, token } = await proxyFor(up.url, { ttlMs: 5000, now: () => t });
    expect((await send(proxy.url, { headers: bearer(token), body: '{}' })).status).toBe(200);
    t += 4999;
    expect((await send(proxy.url, { headers: bearer(token), body: '{}' })).status).toBe(200);
    t += 1;
    expect((await send(proxy.url, { headers: bearer(token), body: '{}' })).status).toBe(401);
    expect(up.seen).toHaveLength(2);
  });

  it('forwards only POST /v1/messages and /v1/messages/count_tokens, answers HEAD / itself, and refuses the rest', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url);
    const h = bearer(token);
    expect((await send(proxy.url, { path: '/v1/messages/count_tokens', headers: h, body: '{}' })).status).toBe(200);
    for (const path of ['/v1/models', '/v1/complete', '/api/eval/sdk-x', '/v1/messages/batches', '/v1/messages/', '/v1/messages/../models', '/', '/V1/MESSAGES']) {
      expect((await send(proxy.url, { path, headers: h, body: '{}' })).status, path).toBe(404);
    }
    for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) expect((await send(proxy.url, { method, headers: h, body: method === 'GET' ? undefined : '{}' })).status, method).toBe(405);
    // HEAD / is the CLI's check that the base URL answers: 200, with no token needed and nothing forwarded.
    expect((await send(proxy.url, { method: 'HEAD', path: '/' })).status).toBe(200);
    expect(up.seen.map((s) => s.url)).toEqual(['/v1/messages/count_tokens']);
  });

  it('refuses a body over the cap with 413 and forwards nothing, declared or streamed', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url, { maxBodyBytes: 1000 });
    expect((await send(proxy.url, { headers: bearer(token), body: Buffer.alloc(1000, 0x61) })).status).toBe(200);
    expect((await send(proxy.url, { headers: bearer(token), body: Buffer.alloc(1001, 0x61) })).status).toBe(413);
    // No content-length: sent in chunks, so only the count of what arrives can stop it.
    const streamed = await new Promise<number>((resolve, reject) => {
      const req = http.request(new URL('/v1/messages', proxy.url), { method: 'POST', headers: { ...bearer(token), 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      for (let i = 0; i < 5; i++) req.write(Buffer.alloc(400, 0x62));
      req.end();
    });
    expect(streamed).toBe(413);
    expect(up.seen).toHaveLength(1);
  });

  it('drops what the client sent as credentials and hop-by-hop headers, and keeps the rest', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(up.url);
    await send(proxy.url, { headers: { ...bearer(token), 'x-api-key': 'client-key', cookie: 'a=b', 'proxy-authorization': 'Basic x', 'x-claude-code-session-id': 's1', 'anthropic-version': '2023-06-01' }, body: '{}' });
    const h = up.seen[0]!.headers;
    expect(h['x-api-key']).toBeUndefined();
    expect(h.cookie).toBeUndefined();
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h['x-claude-code-session-id']).toBe('s1');
    expect(h['anthropic-version']).toBe('2023-06-01');
    expect(h.host).toBe(new URL(up.url).host);
  });

  it('sends an API key as x-api-key and an auth token as Bearer, each without the OAuth beta the CLI added for the run token', async () => {
    const up = await fakeUpstream();
    const key = await proxyFor(up.url, { login: { kind: 'api-key', value: REAL } });
    await send(key.proxy.url, { headers: { ...bearer(key.token), 'anthropic-beta': `${OAUTH_BETA},claude-code-20250219` }, body: '{}' });
    expect(up.seen[0]!.headers['x-api-key']).toBe(REAL);
    expect(up.seen[0]!.headers.authorization).toBeUndefined();
    expect(up.seen[0]!.headers['anthropic-beta']).toBe('claude-code-20250219');
    const gw = await proxyFor(up.url, { login: { kind: 'auth-token', value: REAL } });
    await send(gw.proxy.url, { headers: { ...bearer(gw.token), 'anthropic-beta': OAUTH_BETA }, body: '{}' });
    expect(up.seen[1]!.headers.authorization).toBe(`Bearer ${REAL}`);
    expect(up.seen[1]!.headers['anthropic-beta']).toBeUndefined();
    expect(betaFor('oauth', undefined)).toBe(OAUTH_BETA);
    expect(betaFor('oauth', `a,${OAUTH_BETA}`)).toBe(`a,${OAUTH_BETA}`);
    expect(betaFor('api-key', 'oauth-2099-01-01, b')).toBe('b');
  });

  it('keeps a path prefix in the upstream URL', async () => {
    const up = await fakeUpstream();
    const { proxy, token } = await proxyFor(`${up.url}/gateway/`);
    await send(proxy.url, { path: '/v1/messages?beta=true', headers: bearer(token), body: '{}' });
    expect(up.seen[0]!.url).toBe('/gateway/v1/messages?beta=true');
  });

  it('passes the upstream status and headers through, an error answer included', async () => {
    const up = await fakeUpstream((_req, res) => {
      res.writeHead(429, { 'retry-after': '7', 'request-id': 'req_1', 'content-type': 'application/json' });
      res.end('{"type":"error"}');
    });
    const { proxy, token } = await proxyFor(up.url);
    const r = await send(proxy.url, { headers: bearer(token), body: '{}' });
    expect(r.status).toBe(429);
    expect(r.headers['retry-after']).toBe('7');
    expect(r.headers['request-id']).toBe('req_1');
    expect(r.body).toBe('{"type":"error"}');
  });

  it('streams the answer as it comes: the first event reaches the client before the upstream has finished', async () => {
    let gotFirst!: () => void;
    const first = new Promise<void>((r) => (gotFirst = r));
    const up = await fakeUpstream(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: message_start\ndata: {}\n\n');
      // The rest is sent only after the client has the first part. A proxy that buffered would never get here.
      await first;
      res.end('event: message_stop\ndata: {}\n\n');
    });
    const { proxy, token } = await proxyFor(up.url);
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request(new URL('/v1/messages', proxy.url), { method: 'POST', headers: bearer(token) }, (res) => {
        let text = '';
        res.on('data', (c: Buffer) => {
          text += c.toString('utf8');
          if (text.includes('message_start')) gotFirst();
        });
        res.on('end', () => resolve(text));
      });
      req.on('error', reject);
      req.end('{}');
    });
    expect(body).toBe('event: message_start\ndata: {}\n\nevent: message_stop\ndata: {}\n\n');
  });

  it('answers 502 when the upstream cannot be reached', async () => {
    const dead = await fakeUpstream();
    const url = dead.url;
    await cleanups.pop()!();
    const { proxy, token } = await proxyFor(url);
    expect((await send(proxy.url, { headers: bearer(token), body: '{}' })).status).toBe(502);
  });

  it('logs method, path and status only: no token, login, header value or body', async () => {
    const up = await fakeUpstream();
    const { proxy, token, lines } = await proxyFor(up.url);
    await send(proxy.url, { path: '/v1/messages?beta=true', headers: { ...bearer(token), 'x-custom': HEADER_SECRET }, body: '{"secret-body":1}' });
    await send(proxy.url, { headers: bearer('wrong'), body: '{}' });
    await send(proxy.url, { path: '/nope', headers: { 'x-custom': HEADER_SECRET } });
    expect(lines).toEqual(['credential proxy: POST /v1/messages 200', 'credential proxy: POST /v1/messages 401', 'credential proxy: POST /nope 404']);
    const all = lines.join('\n');
    for (const v of [token, REAL, HEADER_SECRET, 'secret-body', 'beta=true', 'wrong']) expect(all).not.toContain(v);
  });

  it('refuses an upstream that is not http or https', async () => {
    await expect(startCredentialProxy({ login: { kind: 'oauth', value: REAL }, token: newRunToken(), upstream: 'file:///etc/passwd', ttlMs: 1000 })).rejects.toThrow(/http or https/);
  });
});

describe('the run token and the child environment', () => {
  it('makes a fresh 32-byte token each time', () => {
    const a = newRunToken();
    expect(a).toMatch(/^bulig-run-[A-Za-z0-9_-]{43}$/);
    expect(Buffer.from(a.slice('bulig-run-'.length), 'base64url')).toHaveLength(32);
    expect(newRunToken()).not.toBe(a);
  });

  it('picks the login Claude Code would: auth token, then API key, then OAuth token, ignoring empty values', () => {
    expect(loginOf({ CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a' })).toEqual({ kind: 'auth-token', value: 'a' });
    expect(loginOf({ CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'k' })).toEqual({ kind: 'api-key', value: 'k' });
    expect(loginOf({ CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '' })).toEqual({ kind: 'oauth', value: 'o' });
    expect(loginOf({ PATH: '/bin' })).toBeUndefined();
  });

  it('gives the child the proxy, the run token and the quiet switch, and none of the login variables', () => {
    const env = proxiedEnv({ PATH: '/bin', CLAUDE_CODE_OAUTH_TOKEN: 'o', ANTHROPIC_API_KEY: 'k', ANTHROPIC_AUTH_TOKEN: 'a', ANTHROPIC_BASE_URL: 'https://gw.example', CLAUDE_CODE_MAX_TURNS: '3' }, 'http://127.0.0.1:1', 'run-tok');
    expect(env).toEqual({ PATH: '/bin', CLAUDE_CODE_MAX_TURNS: '3', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_CODE_OAUTH_TOKEN: 'run-tok', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  });
});
