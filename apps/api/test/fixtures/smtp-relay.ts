import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { connect, createServer, type TLSSocket } from 'node:tls';
import type { TestContext } from 'node:test';
import { greenmailHost, greenmailSmtpPort } from './greenmail';

type RelayMode = 'healthy' | 'unavailable' | 'holdDataPermission' | 'holdAcknowledgement';

// The receiver stays GreenMail in every case. The relay controls only the timing
// and availability of the path between Taskcup and the receiver.
export async function smtpRelay(t: TestContext, initial: RelayMode) {
  let mode = initial;
  let observed = {connections: 0, dataReady: 0, accepted: 0};
  const sockets = new Set<TLSSocket>();
  const holds = new Map<TLSSocket, string>();
  function track(socket: TLSSocket) {
    sockets.add(socket);
    socket.once('close', () => {
      sockets.delete(socket);
      holds.delete(socket);
    });
    socket.on('error', () => socket.destroy());
    return socket;
  }
  const server = createServer({
    cert: readFileSync('/certs/server.pem'), key: readFileSync('/certs/server.key'),
  }, incoming => {
    track(incoming);
    observed.connections++;
    if (mode === 'unavailable') return incoming.destroy();

    const upstream = track(connect({host: greenmailHost, port: greenmailSmtpPort, servername: greenmailHost}));
    incoming.pipe(upstream);
    incoming.once('close', () => upstream.destroy());
    upstream.once('close', () => incoming.destroy());
    let pending = '';
    let waitingForAcceptance = false;
    upstream.on('data', (chunk: Buffer) => {
      pending += chunk.toString('ascii');
      for (let end = pending.indexOf('\r\n'); end !== -1; end = pending.indexOf('\r\n')) {
        const line = pending.slice(0, end + 2);
        pending = pending.slice(end + 2);
        if (waitingForAcceptance && /^250 /.test(line)) {
          waitingForAcceptance = false;
          observed.accepted++;
          if (mode === 'holdAcknowledgement') continue;
        }
        if (/^354 /.test(line)) {
          waitingForAcceptance = true;
          observed.dataReady++;
          if (mode === 'holdDataPermission') {
            holds.set(incoming, line);
            continue;
          }
        }
        incoming.write(line, 'ascii');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return {
    port: (server.address() as {port: number}).port,
    mode(value: RelayMode) {
      mode = value;
      if (value === 'unavailable') {
        for (const socket of sockets) socket.destroy();
        return;
      }
      if (value !== 'healthy') return;
      for (const [connection, line] of holds) if (!connection.destroyed) connection.write(line, 'ascii');
      holds.clear();
    },
    stats: () => ({...observed}),
    reset() {
      for (const socket of sockets) socket.destroy();
      observed = {connections: 0, dataReady: 0, accepted: 0};
    },
  };
}
