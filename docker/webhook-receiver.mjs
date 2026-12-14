import { createServer } from 'node:http';

const received = new Map();
createServer(async (request, response) => {
  if (request.url === '/health') return response.writeHead(204).end();
  const match = /^\/(events|received)\/([a-f0-9]{12})$/.exec(request.url ?? '');
  if (!match) return response.writeHead(404).end();
  const [, route, scope] = match;
  if (request.method === 'GET' && route === 'received') {
    return response.writeHead(200, {'content-type':'application/json'})
      .end(JSON.stringify(received.get(scope) ?? []));
  }
  if (request.method !== 'POST' || route !== 'events') return response.writeHead(405).end();
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) return response.writeHead(413).end();
    chunks.push(chunk);
  }
  const entries = received.get(scope) ?? [];
  entries.push({signature:request.headers['x-taskcup-signature'],body:Buffer.concat(chunks).toString('utf8')});
  received.set(scope, entries.slice(-100));
  response.writeHead(200, {'content-type':'text/plain; charset=utf-8'}).end('Принято локальным приёмником');
}).listen(3005, '0.0.0.0');
