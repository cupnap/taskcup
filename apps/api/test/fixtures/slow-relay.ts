import {once} from 'node:events';
import {readFileSync} from 'node:fs';
import {connect, createServer, type TLSSocket} from 'node:tls';
import type {TestContext} from 'node:test';
import {greenmailHost, greenmailSmtpPort} from './greenmail';

// Forwards to GreenMail and delays each DATA acknowledgement, so letters stay in flight.
export async function slowRelay(t: TestContext, ackDelayMs: number) {
  const stats = {connections: 0, inData: 0, maxInData: 0, accepted: 0};
  const sockets = new Set<TLSSocket>();
  const track = (socket: TLSSocket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.on('error', () => socket.destroy());
    return socket;
  };
  const server = createServer({cert: readFileSync('/certs/server.pem'), key: readFileSync('/certs/server.key')}, incoming => {
    track(incoming);
    stats.connections++;
    const upstream = track(connect({host: greenmailHost, port: greenmailSmtpPort, servername: greenmailHost}));
    incoming.pipe(upstream);
    incoming.once('close', () => upstream.destroy());
    upstream.once('close', () => incoming.destroy());
    let pending = '';
    let waiting = false;
    upstream.on('data', (chunk: Buffer) => {
      pending += chunk.toString('ascii');
      for (let end = pending.indexOf('\r\n'); end !== -1; end = pending.indexOf('\r\n')) {
        const line = pending.slice(0, end + 2);
        pending = pending.slice(end + 2);
        if (/^354 /.test(line)) {
          waiting = true;
          stats.inData++;
          stats.maxInData = Math.max(stats.maxInData, stats.inData);
        } else if (waiting && /^250 /.test(line)) {
          waiting = false;
          setTimeout(() => {
            stats.inData--;
            stats.accepted++;
            if (!incoming.destroyed) incoming.write(line, 'ascii');
          }, ackDelayMs);
          continue;
        }
        incoming.write(line, 'ascii');
      }
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return {port: (server.address() as {port: number}).port, stats};
}
