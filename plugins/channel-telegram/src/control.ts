import { chmodSync, lstatSync, statSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { dirname } from 'node:path';

/**
 * THE HOST CONTROL SOCKET (issue #104, 20 Dec 2026). On a server that runs `bulig serve`, a second process cannot write to
 * the record (the database lock, the writer lock and the executor lease all refuse it), and serve only reacts to events it
 * emits itself. So a person on the host who wants to act on an open approval talks to the running serve through this unix
 * socket, and the Telegram channel acts inside serve.
 *
 * It does two things only, on purpose:
 *  - resend: send the open approval card to Telegram again (a card Telegram dropped or delayed).
 *  - deny: cancel a job that waits on an approval, with the same checks as the Deny button.
 * It never approves. A yes stays a tap on the card, so nobody who can reach the host (a person or an agent with sudo)
 * can approve a plan or a merge from there.
 *
 * Who may connect: the socket file is mode 0600 and lives in a folder that only its owner can write, so only the user
 * serve runs as (and root) can open it. Node cannot read the peer's uid, so the file mode is the wall.
 */

export type ControlAction = 'resend' | 'deny';
export interface ControlRequest {
  action: ControlAction;
  jobId: string;
  /** The full id of the approval stage a deny answers, as printed with the question. Not used by resend. */
  stageId?: string;
}
export interface ControlReply {
  ok: boolean;
  message: string;
}
export type ControlHandler = (req: ControlRequest) => Promise<ControlReply>;

/** One request is one line of JSON. Anything longer is not a request. */
export const MAX_REQUEST_BYTES = 4096;
const JOB_ID = /^[0-9a-f-]{36}$/;
const STAGE_ID = /^[0-9A-Za-z_-]{1,128}$/;

/** A request line, checked. A string is the reason it was refused. */
export function parseRequest(line: string): ControlRequest | string {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return 'not JSON';
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'not a JSON object';
  const r = raw as Record<string, unknown>;
  if (r.action !== 'resend' && r.action !== 'deny') return 'action must be "resend" or "deny" (approve is a tap on the card, never the host)';
  if (typeof r.jobId !== 'string' || !JOB_ID.test(r.jobId)) return 'jobId must be a full job id';
  if (r.action === 'deny') {
    if (typeof r.stageId !== 'string' || !STAGE_ID.test(r.stageId)) return 'a deny must name the full id of the approval stage it answers';
    return { action: 'deny', jobId: r.jobId, stageId: r.stageId };
  }
  return { action: 'resend', jobId: r.jobId };
}

/**
 * The folder the socket goes in must belong to this user and be writable by nobody else, or someone else could swap the
 * socket for their own between our listen and their connect. Throws with the reason.
 */
export function checkSocketFolder(path: string): void {
  const dir = dirname(path);
  let st;
  try {
    st = statSync(dir);
  } catch {
    throw new Error(`the folder ${dir} for the control socket does not exist`);
  }
  if (!st.isDirectory()) throw new Error(`${dir} (for the control socket) is not a folder`);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new Error(`the folder ${dir} for the control socket belongs to another user`);
  if (st.mode & 0o022) throw new Error(`the folder ${dir} for the control socket is writable by its group or by everyone; make it 0700 or 0755`);
}

/** Remove a socket file left by an earlier serve. Refuses to touch anything at that path that is not a socket. */
function clearStale(path: string): void {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return; // nothing there
  }
  if (!st.isSocket()) throw new Error(`${path} exists and is not a socket, so the control socket was not started there`);
  unlinkSync(path);
}

/** Listen on `path` (mode 0600) and answer each request line with one reply line. Resolves once listening. */
export async function startControlSocket(path: string, handler: ControlHandler, warn: (m: string) => void): Promise<Server> {
  checkSocketFolder(path);
  clearStale(path);
  const server = createServer((sock) => {
    sock.setEncoding('utf8');
    sock.setTimeout(10_000, () => sock.destroy());
    let buf = '';
    let done = false;
    const answer = (reply: ControlReply) => {
      if (done) return;
      done = true;
      sock.end(`${JSON.stringify(reply)}\n`);
    };
    sock.on('error', () => undefined);
    sock.on('data', (chunk: string) => {
      if (done) return;
      buf += chunk;
      if (buf.length > MAX_REQUEST_BYTES) return answer({ ok: false, message: 'request too long' });
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      const req = parseRequest(buf.slice(0, nl));
      if (typeof req === 'string') return answer({ ok: false, message: req });
      handler(req).then(answer, (err: unknown) => answer({ ok: false, message: err instanceof Error ? err.message : String(err) }));
    });
  });
  server.on('error', (err) => warn(`control socket: ${err.message}`));
  // The file is created by listen. A umask of 0177 makes it 0600 from the first moment; chmod after is the second lock.
  const old = process.umask(0o177);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } finally {
    process.umask(old);
  }
  chmodSync(path, 0o600);
  return server;
}

/** Close the server and remove its socket file. */
export async function stopControlSocket(server: Server | undefined, path: string | undefined): Promise<void> {
  if (!server) return;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (path) {
    try {
      if (lstatSync(path).isSocket()) unlinkSync(path);
    } catch {
      // already gone
    }
  }
}

/** Send one request to a running serve and wait for its reply. Used by `bulig resend` and `bulig deny`. */
export function sendControl(path: string, req: ControlRequest, timeoutMs = 15_000): Promise<ControlReply> {
  return new Promise((resolve, reject) => {
    const sock = createConnection(path);
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('the running serve did not answer in time'));
    }, timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(`${JSON.stringify(req)}\n`));
    sock.on('data', (c: string) => (buf += c));
    sock.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on('end', () => {
      clearTimeout(timer);
      try {
        const reply = JSON.parse(buf.trim()) as ControlReply;
        if (typeof reply?.ok !== 'boolean' || typeof reply.message !== 'string') throw new Error('bad reply');
        resolve(reply);
      } catch {
        reject(new Error(`the running serve sent an answer that is not a reply: ${buf.slice(0, 200)}`));
      }
    });
  });
}
