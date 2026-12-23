// THE PER-RUN CREDENTIAL PROXY (ADR 0017 point 6). A Claude run used to hold the real Claude login in its environment, and with it
// every command it started, so a prompt-injected stage could hand it out in any form (reversed, split, gzipped) and no screen would know.
// Now the run gets a token made for it alone and the address of this proxy; the proxy holds the real login, in memory only, and puts it
// on the requests it forwards to the model API. A run token is refused as soon as its run ends, so one that leaks, in any form, opens
// nothing.
//
// What the spike proved (docs/spikes/0017-step6-credential-proxy.md, Claude Code 2.1.211): with ANTHROPIC_BASE_URL pointing here and
// CLAUDE_CODE_OAUTH_TOKEN set to the run token, every model call comes here as `POST /v1/messages?beta=true` with
// `authorization: Bearer <run token>` and the OAuth beta header the CLI adds itself; with CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
// nothing else leaves the CLI; it also sends `HEAD /` to see that the base URL answers. A swapped real login answered 200.
//
// What it does, and nothing more:
//  - listens on 127.0.0.1, on a port the OS picks, for the life of one run;
//  - answers `HEAD /` with 200 and forwards nothing;
//  - forwards only `POST /v1/messages` and `POST /v1/messages/count_tokens` (a query string is kept); any other path is 404, any other
//    method on those paths 405;
//  - takes the credential only from `authorization: Bearer`, compared in constant time with the run token (timingSafeEqual over two
//    SHA-256 digests, so the lengths never differ); a missing, wrong, revoked or expired token is 401, and nothing is forwarded;
//  - reads at most `maxBodyBytes` of a request (413 past that) before it forwards anything;
//  - drops every credential the client sent (`authorization`, `x-api-key`, cookies) and the hop-by-hop headers, and adds the real login
//    the way its kind needs it (see LoginKind);
//  - streams the answer back as it comes, status and headers included, with only the hop-by-hop headers left out;
//  - logs one line per request (method, path, status), never a header value or a body.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';

/**
 * How the real login is sent upstream.
 *  - `oauth` (CLAUDE_CODE_OAUTH_TOKEN, a `claude setup-token` login, what the server uses): `authorization: Bearer`, and the
 *    `oauth-2025-04-20` beta, which the CLI already sends when it holds an OAuth token (it holds the run token as one).
 *  - `api-key` (ANTHROPIC_API_KEY): `x-api-key`, with any `oauth-*` beta taken out, since the CLI adds it for the run token.
 *  - `auth-token` (ANTHROPIC_AUTH_TOKEN, a gateway's bearer): `authorization: Bearer`, with any `oauth-*` beta taken out, as the CLI
 *    sends it for that variable.
 */
export type LoginKind = 'oauth' | 'api-key' | 'auth-token';

export interface Login {
  kind: LoginKind;
  value: string;
}

/**
 * The variable each kind comes from, in the order one is picked when the environment holds more than one: Claude Code's own documented
 * order, so a host with two set is billed to the same login as when Claude held them itself.
 */
export const LOGIN_VARS: readonly (readonly [string, LoginKind])[] = [
  ['ANTHROPIC_AUTH_TOKEN', 'auth-token'],
  ['ANTHROPIC_API_KEY', 'api-key'],
  ['CLAUDE_CODE_OAUTH_TOKEN', 'oauth'],
];

/** The model API, when the host's environment names no ANTHROPIC_BASE_URL of its own. */
export const DEFAULT_UPSTREAM = 'https://api.anthropic.com';
/** The beta the model API wants with an OAuth login. */
export const OAUTH_BETA = 'oauth-2025-04-20';
/** The most of one request body that is read. A long session with images is a few MB; this leaves room and stops a flood. */
export const MAX_PROXY_BODY_BYTES = 64 * 1024 * 1024;
/** The paths that are forwarded, without the query string. */
export const PROXY_PATHS: readonly string[] = ['/v1/messages', '/v1/messages/count_tokens'];

const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'content-length']);
const CLIENT_CREDENTIALS = new Set(['authorization', 'x-api-key', 'cookie']);

/** A fresh run token: 32 random bytes. The prefix only makes it easy to tell apart from a real login in a log or a screen note. */
export function newRunToken(): string {
  return `bulig-run-${randomBytes(32).toString('base64url')}`;
}

/** The real login in an environment, if it holds one (a non-empty value in one of LOGIN_VARS). */
export function loginOf(env: NodeJS.ProcessEnv): Login | undefined {
  for (const [name, kind] of LOGIN_VARS) {
    const value = env[name];
    if (value) return { kind, value };
  }
  return undefined;
}

/** True when `presented` is `expected`, compared in constant time whatever the two lengths are. */
export function sameToken(presented: string, expected: string): boolean {
  const a = createHash('sha256').update(presented, 'utf8').digest();
  const b = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(a, b);
}

/** `anthropic-beta` for the upstream request: the CLI's list, with the OAuth beta made present (oauth) or taken out (the other kinds). */
export function betaFor(kind: LoginKind, beta: string | string[] | undefined): string | undefined {
  const list = (Array.isArray(beta) ? beta.join(',') : (beta ?? '')).split(',').map((b) => b.trim()).filter(Boolean);
  const kept = kind === 'oauth' ? (list.includes(OAUTH_BETA) ? list : [...list, OAUTH_BETA]) : list.filter((b) => !b.startsWith('oauth-'));
  return kept.length ? kept.join(',') : undefined;
}

/** The headers sent upstream: the client's, without its credentials and the hop-by-hop ones, plus the real login. */
export function upstreamHeaders(incoming: http.IncomingHttpHeaders, login: Login, bodyBytes: number): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || HOP_BY_HOP.has(name) || CLIENT_CREDENTIALS.has(name) || name === 'anthropic-beta') continue;
    out[name] = value;
  }
  const beta = betaFor(login.kind, incoming['anthropic-beta']);
  if (beta) out['anthropic-beta'] = beta;
  if (login.kind === 'api-key') out['x-api-key'] = login.value;
  else out.authorization = `Bearer ${login.value}`;
  out['content-length'] = String(bodyBytes);
  return out;
}

export interface ProxyOptions {
  login: Login;
  /** The run token the child holds. */
  token: string;
  /** Where requests go: DEFAULT_UPSTREAM, or the host's own ANTHROPIC_BASE_URL. A path in it is kept as a prefix. */
  upstream?: string;
  /**
   * New requests with the token are refused this long after the proxy starts, even if nobody revokes it (the backstop for a run that is
   * never cleaned up). A stream already running is not cut by this; revoke() does that.
   */
  ttlMs: number;
  maxBodyBytes?: number;
  /** One line per request: method, path, status. Never a header value or a body. */
  log?: (line: string) => void;
  /** The clock, for tests. */
  now?: () => number;
}

export interface CredentialProxy {
  /** The base URL the child is given: `http://127.0.0.1:<port>`. */
  readonly url: string;
  /** Refuse the run token from now on. In-flight requests are cut. */
  revoke(): void;
  /** Revoke, stop listening and close every connection. Never rejects. */
  close(): Promise<void>;
}

/** Start one run's proxy. Resolves once it listens. */
export async function startCredentialProxy(opts: ProxyOptions): Promise<CredentialProxy> {
  const upstream = new URL(opts.upstream ?? DEFAULT_UPSTREAM);
  if (upstream.protocol !== 'https:' && upstream.protocol !== 'http:') throw new Error(`the upstream must be http or https, not ${upstream.protocol}`);
  const prefix = upstream.pathname.replace(/\/+$/, '');
  const transport = upstream.protocol === 'https:' ? https : http;
  const agent = new transport.Agent({ keepAlive: true });
  const now = opts.now ?? Date.now;
  const expiresAt = now() + opts.ttlMs;
  const maxBody = opts.maxBodyBytes ?? MAX_PROXY_BODY_BYTES;
  const log = opts.log ?? (() => {});
  let revoked = false;
  const inflight = new Set<http.ClientRequest>();
  const live = () => !revoked && now() < expiresAt;

  const answer = (res: http.ServerResponse, status: number, message?: string) => {
    if (res.headersSent) return void res.destroy();
    const body = message ? JSON.stringify({ type: 'error', error: { type: status === 401 ? 'authentication_error' : 'invalid_request_error', message } }) : '';
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
    res.end(body);
  };

  const server = http.createServer((req, res) => {
    const method = req.method ?? '';
    const rawPath = req.url ?? '';
    const path = rawPath.split('?')[0] ?? '';
    const done = (status: number, message?: string) => {
      log(`credential proxy: ${method} ${path} ${status}`);
      answer(res, status, message);
      req.resume();
    };
    if (path === '/' && method === 'HEAD') return done(200);
    if (!PROXY_PATHS.includes(path)) return done(404, 'not a path this proxy forwards');
    if (method !== 'POST') return done(405, 'only POST is forwarded');
    const auth = req.headers.authorization;
    const presented = typeof auth === 'string' && /^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : undefined;
    if (presented === undefined || !sameToken(presented, opts.token) || !live()) return done(401, 'run token refused');
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > maxBody) return done(413, 'request body too large');

    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on('data', (c: Buffer) => {
      if (over) return;
      size += c.length;
      if (size > maxBody) {
        over = true;
        chunks.length = 0;
        done(413, 'request body too large');
        return;
      }
      chunks.push(c);
    });
    req.on('error', () => res.destroy());
    req.on('end', () => {
      if (over) return;
      // Checked again: the run may have ended while the body came in.
      if (!live()) return done(401, 'run token refused');
      const body = Buffer.concat(chunks);
      const up = transport.request(
        { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port || undefined, method: 'POST', path: prefix + rawPath, headers: upstreamHeaders(req.headers, opts.login, body.length), agent },
        (ur) => {
          log(`credential proxy: ${method} ${path} ${ur.statusCode ?? 0}`);
          const headers: http.OutgoingHttpHeaders = {};
          for (const [name, value] of Object.entries(ur.headers)) if (value !== undefined && !HOP_BY_HOP.has(name)) headers[name] = value;
          res.writeHead(ur.statusCode ?? 502, headers);
          ur.pipe(res);
          ur.on('error', () => res.destroy());
        },
      );
      inflight.add(up);
      up.on('close', () => inflight.delete(up));
      up.on('error', () => (res.headersSent ? res.destroy() : done(502, 'the model API could not be reached')));
      res.on('close', () => {
        if (!res.writableFinished) up.destroy();
      });
      up.end(body);
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 0; // a streamed answer can run for minutes

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  const revoke = () => {
    revoked = true;
    for (const r of inflight) r.destroy();
  };
  let closing: Promise<void> | undefined;
  return {
    url: `http://127.0.0.1:${port}`,
    revoke,
    close: () =>
      (closing ??= new Promise<void>((resolve) => {
        revoke();
        server.close(() => resolve());
        server.closeAllConnections();
        agent.destroy();
      })),
  };
}

/**
 * The child's environment for a proxied run: every login variable taken out, and the proxy's address, the run token (as an OAuth token,
 * so the CLI adds the OAuth beta and Claude Code 2.1.211 keeps it out of every command it starts) and the switch that keeps the CLI from
 * calling anything but the base URL put in.
 */
export function proxiedEnv(env: NodeJS.ProcessEnv, url: string, token: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) if (!LOGIN_VARS.some(([n]) => n === name)) out[name] = value;
  return { ...out, ANTHROPIC_BASE_URL: url, CLAUDE_CODE_OAUTH_TOKEN: token, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
}
