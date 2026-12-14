import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Pool } from 'pg';
import {createTestServer, webSetupPayload} from './harness';

test('API survives loss of idle database connections, reports 503 and recovers', async (t) => {
  const admin = new Pool({ connectionString: process.env.DATABASE_URL });
  const { base, db, close } = await createTestServer();
  const name = new URL(process.env.DATABASE_URL!).pathname.slice(1);
  assert.match(name, /^taskcup_case_[a-f0-9]+$/);
  t.after(async () => {
    await admin.query('ALTER DATABASE ' + name + ' ALLOW_CONNECTIONS true');
    await admin.end();
    await close();
  });
  assert.equal((await fetch(base + '/auth/setup')).status, 200);
  await admin.query('ALTER DATABASE ' + name + ' ALLOW_CONNECTIONS false');
  await admin.query(
    'SELECT pg_terminate_backend(pid,2000) FROM pg_stat_activity WHERE datname=$1',
    [name],
  );
  const response = await fetch(base + '/auth/setup');
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'Database temporarily unavailable',
    },
  });
  await admin.query('ALTER DATABASE ' + name + ' ALLOW_CONNECTIONS true');
  assert.equal((await fetch(base + '/auth/setup')).status, 200);
  assert.equal((await db.pool.query('SELECT 1')).rowCount, 1);
});

test('connections enforce positive lock and statement timeouts', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  const settings = await db.pool.query<{ valid: boolean }>(
    "SELECT current_setting('lock_timeout')::interval > interval '0' AND current_setting('statement_timeout')::interval > interval '0' AS valid",
  );
  assert.equal(settings.rows[0]?.valid, true);
});

test('nested work shares the outer transaction and its rollback', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  await assert.rejects(
    db.transaction(async (outer) => {
      await db.transaction(async (nested) => {
        assert.equal(
          (await nested.client.query('SELECT txid_current() AS id')).rows[0]
            ?.id,
          (await outer.client.query('SELECT txid_current() AS id')).rows[0]?.id,
        );
      });
      throw Error('outer rollback');
    }),
    /outer rollback/,
  );
});

test('failed rollback preserves the application error and discards its connection', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  const original = new Error('Ошибка записи данных');
  await assert.rejects(
    db.transaction(async ({ client }) => {
      // Closing a transaction connection makes the subsequent rollback fail.
      await client
        .query('SELECT pg_terminate_backend(pg_backend_pid())')
        .catch(() => undefined);
      throw original;
    }),
    (error) => error === original,
  );
  assert.equal((await db.pool.query('SELECT 1')).rowCount, 1);
});

for (const code of ['55P03', '57014', '40001', '40P01']) {
  test('HTTP transaction policy for SQLSTATE ' + code, async (t) => {
    const { base, db, close } = await createTestServer();
    t.after(close);
    // A sequence survives rollback and counts actual executions in PostgreSQL.
    await db.pool.query(`CREATE SEQUENCE setup_attempt;
      CREATE FUNCTION interrupt_setup() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('setup_attempt') <= 5 THEN
          RAISE EXCEPTION 'Временная ошибка записи' USING ERRCODE='${code}';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER setup_conflict BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION interrupt_setup()`);
    const setup = () =>
      fetch(base + '/auth/setup', {
        method: 'POST',
        headers: {
          origin: 'http://taskcup.test',
          'x-taskcup-request': '1',
          'content-type': 'application/json',
        },
        body: JSON.stringify(webSetupPayload({
          email: 'admin@example.test',
          name: 'Марина Лебедева',
          password: 'first-long-password',
        })),
      });
    const response = await setup();
    const retryable = ['40001', '40P01'].includes(code);
    assert.equal(response.status, retryable ? 409 : 503);
    assert.equal(
      (await response.json()).error.code,
      retryable ? 'CONFLICT' : 'SERVICE_UNAVAILABLE',
    );
    if (!retryable)
      assert.match(response.headers.get('retry-after') ?? '', /^[1-9]\d*$/);
    assert.equal(
      (await db.pool.query('SELECT last_value FROM setup_attempt')).rows[0]
        ?.last_value,
      retryable ? '4' : '1',
    );
    if (retryable) {
      assert.equal((await setup()).status, 201);
      assert.equal(
        (await db.pool.query('SELECT last_value FROM setup_attempt')).rows[0]
          ?.last_value,
        '6',
      );
    }
  });
}
