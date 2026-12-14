import assert from 'node:assert/strict';
import { stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Pool } from 'pg';
import { createTestServer } from './harness';

export async function waitForFile(path: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await stat(path).then(() => true, () => false)) return;
    await delay(20);
  }
  throw new Error('Timed out waiting for ' + path);
}

async function main() {
  const [dir, name, role] = process.argv.slice(2);
  assert.ok(dir && name && role);
  if (role === 'clone') {
    Client.prototype.query = new Proxy(Client.prototype.query, {
      apply(query, client, args) {
        if (typeof args[0] === 'string' && args[0].startsWith('CREATE DATABASE taskcup_case_')) {
          return (async () => {
            await writeFile(join(dir, 'cloning'), '');
            await waitForFile(join(dir, 'continue'));
            return Reflect.apply(query, client, args);
          })();
        }
        return Reflect.apply(query, client, args);
      },
    });
  }
  const server = await createTestServer(undefined, {
    name,
    sources: [join(dir, role + '.txt')],
    async build(pool) {
      const { rows } = await pool.query('SHOW transaction_timeout');
      assert.equal(rows[0].transaction_timeout, '15min');
      await pool.query('CREATE TABLE isolation_example (body text)');
      await pool.query('INSERT INTO isolation_example VALUES ($1)', ['Карточка ' + role]);
      if (role === 'crash') {
        await writeFile(join(dir, role), '');
        await delay(60_000); // The parent terminates this build.
      } else if (role !== 'clone') {
        await writeFile(join(dir, role), '');
        await waitForFile(join(dir, role === 'first' ? 'second' : 'first'));
      }
    },
  });
  const raw = new Pool({ connectionString: process.env.DATABASE_URL });
  try {
    const result = await server.db.pool.query<{ body: string }>('SELECT body FROM isolation_example');
    assert.equal(result.rows[0]?.body, 'Карточка ' + role);
    const timeout = await raw.query<{ transaction_timeout: string }>('SHOW transaction_timeout');
    assert.equal(timeout.rows[0]?.transaction_timeout, '1min');
  } finally {
    await raw.end();
    await server.close();
  }
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
