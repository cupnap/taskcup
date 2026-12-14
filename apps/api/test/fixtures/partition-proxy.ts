import assert from 'node:assert/strict';
import { connect, createServer, type Socket } from 'node:net';

export async function partitionProxy(direct:URL) {
  let frozen = false;
  const sockets = new Set<Socket>();
  const server = createServer(client => {
    const upstream = connect(Number(direct.port || 5432),direct.hostname);
    for (const socket of [client,upstream]) {
      sockets.add(socket);
      socket.on('error',() => socket.destroy()).once('close',() => {
        sockets.delete(socket);
        (socket===client ? upstream : client).destroy();
      });
    }
    client.pipe(upstream);
    upstream.pipe(client);
    if (frozen) {
      client.pause();
      upstream.pause();
    }
  });
  await new Promise<void>((resolve,reject) => {
    server.once('error',reject);
    server.listen(0,'127.0.0.1',resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address!=='string');
  const url = new URL(direct);
  url.hostname = '127.0.0.1';
  url.port = String(address.port);
  return {
    url,
    freeze() { frozen = true; for (const socket of sockets) socket.pause(); },
    thaw() { frozen = false; for (const socket of sockets) socket.resume(); },
    close() {
      for (const socket of sockets) socket.destroy();
      return new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
