import { connect, createServer, type Socket } from 'node:net';
import { parse as parseConnectionString } from 'pg-connection-string';

// A relay between a store and its Postgres, for tests where the connection has to die at one exact moment. No vitest in this file.

/** What happens to a COMMIT: the server gets it and its answer is lost, or the server never gets it. The store sees the same in both. */
export type Loss = 'landed' | 'not landed';

export async function relay(url: string) {
  const { host, port } = parseConnectionString(url);
  const sockets = new Set<Socket>();
  const held: (() => void)[] = [];
  const mains = new Set<() => void>();
  let plan: { loss: Loss; marks: string[] } | undefined;
  const state = {
    url: '',
    /** Take new connections but do not pass them on, until `letGo`. */
    hold: false,
    held,
    letGo: () => held.splice(0).forEach((go) => go()),
    /** Hang up once, at the next COMMIT that follows a statement holding every one of `marks` (at the very next one when there are none). */
    loseCommit: (loss: Loss, ...marks: string[]) => void (plan = { loss, marks }),
    /** True once the planned COMMIT was lost. */
    lost: false,
    /** Answer the next ROLLBACK with this code, the way a server does that is ending the session, and hang up a moment later. */
    goodbyeAtRollback: undefined as string | undefined,
    /** How long a client's goodbye takes to reach the server, and so how long the server keeps the session. */
    goodbyeMs: 0,
    /**
     * Cut only the client's side from now on: it is told the connection is gone, and the server hears nothing and keeps the session, as when
     * a network drops. Applies to `loseCommit` and `cutMain`.
     */
    oneSided: false,
    /** Cut the store's main connections that are open now. The lease connection has another name and stays. */
    cutMain: () => mains.forEach((cut) => cut()),
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
  // allowHalfOpen: a client that hangs up waits for the other end, as it does with a real server.
  const server = createServer({ allowHalfOpen: true }, (client) => {
    sockets.add(client);
    client.on('error', () => {});
    const pass = () => {
      const upstream = host!.startsWith('/') ? connect(`${host}/.s.PGSQL.${port}`) : connect(Number(port ?? 5432), host!);
      sockets.add(upstream);
      upstream.on('error', () => {});
      const hangUp = () => {
        mains.delete(hangUp);
        if (!state.oneSided) return void (client.destroy(), upstream.destroy());
        client.off('end', gone).off('close', gone).removeAllListeners('data');
        upstream.removeAllListeners('data').resume();
        client.resetAndDestroy();
      };
      const gone = () => void (mains.delete(hangUp), setTimeout(() => upstream.end(), state.goodbyeMs));
      let armed = false;
      let loseAnswer = false;
      client.on('data', (chunk) => {
        if (chunk.includes('application_name\0bulig\0')) mains.add(hangUp);
        if (plan?.marks.every((m) => chunk.includes(m))) armed = true;
        if (plan && armed && chunk.includes('COMMIT\0')) {
          const { loss } = plan;
          plan = undefined;
          state.lost = true;
          if (loss === 'not landed') return hangUp();
          loseAnswer = true;
        }
        if (state.goodbyeAtRollback && chunk.includes('ROLLBACK\0')) {
          const fields = Buffer.from(`SFATAL\0VFATAL\0C${state.goodbyeAtRollback}\0Mterminating connection\0\0`);
          state.goodbyeAtRollback = undefined;
          upstream.destroy();
          const length = Buffer.alloc(4);
          length.writeInt32BE(fields.length + 4);
          client.write(Buffer.concat([Buffer.from('E'), length, fields]));
          return void setTimeout(() => client.destroy(), 100);
        }
        const goodbye = chunk.length === 5 && chunk[0] === 'X'.charCodeAt(0);
        if (goodbye && state.goodbyeMs) return void setTimeout(() => upstream.write(chunk), state.goodbyeMs);
        upstream.write(chunk);
      });
      upstream.on('data', (chunk) => {
        if (loseAnswer) return hangUp(); // the server has answered, so the commit is done
        client.write(chunk);
      });
      client.on('end', gone);
      client.on('close', gone);
      upstream.on('close', () => (state.goodbyeAtRollback ? undefined : client.destroy()));
    };
    if (state.hold) held.push(pass);
    else pass();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const u = new URL(url);
  u.search = '';
  u.hostname = '127.0.0.1';
  u.port = String((server.address() as { port: number }).port);
  state.url = u.toString();
  return state;
}
