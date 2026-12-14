import { AsyncLocalStorage } from 'node:async_hooks';
import { addAbortListener } from 'node:events';
// eslint-disable-next-line taskcup/outbound-client -- pg owns the protocol and needs a socket that can be shut down locally.
import { Socket } from 'node:net';

const databaseShutdown = new AsyncLocalStorage<AbortSignal>();

export function withDatabaseShutdown<T>(signal: AbortSignal, work: () => T) {
  return databaseShutdown.run(signal, work);
}

export function databaseStream() {
  const signal = databaseShutdown.getStore();
  if (!signal) return;
  return () => {
    const socket = new Socket();
    const listener = addAbortListener(signal, () => socket.destroy());
    socket.once('close', () => listener[Symbol.dispose]());
    return socket;
  };
}

// Node's pg driver exposes TCP keepalive, but not TCP_USER_TIMEOUT on the
// local socket. Apply the PostgreSQL setting to the server side of each
// connection, and bound application-side waits with the pool deadlines.
export const databaseTransport = {
  get stream() { return databaseStream(); },
  keepAlive:true,
  keepAliveInitialDelayMillis:10_000,
  // Keep the TLS sessions used by periodic workers across their idle turns.
  idleTimeoutMillis:65_000,
  options:'-c tcp_keepalives_idle=10 -c tcp_keepalives_interval=5 -c tcp_keepalives_count=3 -c tcp_user_timeout=15000',
};
