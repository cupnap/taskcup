import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createConnection} from 'node:net';

assert.notEqual(process.getuid(), 0, 'extractor runs as root');
for (const name of ['/fixture/foreign-readable', '/etc/taskcup/api.env', '/var/lib/taskcup/attachments'])
  await assert.rejects(readFile(name), {code: /^(EACCES|EPERM|ENOENT)$/});

await assert.rejects(new Promise((resolve, reject) => {
  const socket = createConnection({host: '127.0.0.1', port: 3000});
  socket.on('error', reject);
  socket.on('connect', () => { socket.destroy(); resolve(); });
  socket.setTimeout(3000, () => { socket.destroy(); reject(new Error('Network attempt timed out')); });
}), {code: /^(EACCES|EPERM|EAFNOSUPPORT|ENETUNREACH|ECONNREFUSED)$/});
console.log('system: extractor shell can neither connect to HTTP API nor read files outside its sandbox');
