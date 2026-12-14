import type { Client } from 'pg';

export function closeListenConnection(client: Client) {
  const closed = client.end();
  // This session has no application work to drain. Close it locally even
  // if an unresponsive peer never closes its side of the connection.
  client.connection.stream.destroy();
  return closed;
}
