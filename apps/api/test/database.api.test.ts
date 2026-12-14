import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';
import { EventBus } from '../src/core/database';
import {createTestServer, webSetupPayload} from './harness';
import { setTimeout as delay } from 'node:timers/promises';
import type { DeliveredEvent } from '@taskcup/shared';
test('new application database sessions inherit jit=off', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  const { rows } = await db.pool.query("SELECT setting,source FROM pg_settings WHERE name='jit'");
  assert.deepEqual(rows, [{ setting: 'off', source: 'database' }]);
});

test('rollback discards writes and project events; commit publishes after writes are visible', async () => {
  const { app, db, close } = await createTestServer();
  const bus = app.get(EventBus);
  const events: DeliveredEvent[] = [];
  const event = {
    type: 'project.created',
    payload: { projectId: '00000000-0000-4000-8000-000000000001' },
  } as const;
  const unsubscribe = bus.subscribe((value) => {
    if (value.type === event.type) events.push(value);
  }, {
    mode: 'broadcast',
    name: 'probe',
  });
  try {
    await db.pool.query('CREATE TABLE transaction_probe (label text)');
    await assert.rejects(
      db.transaction(async (tx) => {
        await tx.client.query('INSERT INTO transaction_probe VALUES ($1)', [
          'Отменён',
        ]);
        tx.publish(event);
        throw Error('отмена');
      }),
      /отмена/,
    );
    assert.equal(events.length, 0);
    assert.equal(
      (await db.pool.query('SELECT * FROM transaction_probe')).rowCount,
      0,
    );
    await db.transaction(async (tx) => {
      await tx.client.query('INSERT INTO transaction_probe VALUES ($1)', [
        'Принят',
      ]);
      tx.publish(event);
      assert.equal(events.length, 0);
    });
    for (let n = 0; !events.length && n < 100; ++n) await delay(20);
    assert.match(events[0]?.id ?? '', /^[a-f0-9-]{36}$/);
    assert.deepEqual(events, [{ ...event, id: events[0]!.id }]);
    assert.deepEqual(
      (await db.pool.query('SELECT label FROM transaction_probe')).rows,
      [{ label: 'Принят' }],
    );
  } finally {
    unsubscribe();
    await close();
  }
});

test('a failed event subscriber does not hide a committed result or starve other subscribers', async () => {
  const { app, db, close } = await createTestServer();
  const bus = app.get(EventBus);
  const event = {
    type: 'project.updated',
    payload: { projectId: '00000000-0000-4000-8000-000000000001' },
  } as const;
  const delivered: DeliveredEvent[] = [];
  let attempts = 0;
  bus.subscribe(
    () => {
      if (++attempts === 1) throw new Error('listener unavailable');
    },
    { mode: 'durable', name: 'retry', types: [event.type] },
  );
  bus.subscribe(
    (value) => {
      if (value.type === event.type) delivered.push(value);
    },
    { mode: 'broadcast', name: 'healthy' },
  );
  try {
    const saved = await db.transaction(async (tx) => {
      const { rows } = await tx.client.query<{ label: string }>(
        "SELECT 'Сохранено' AS label",
      );
      tx.publish(event);
      return rows[0]?.label;
    });
    assert.equal(saved, 'Сохранено');
    for (let n = 0; (!delivered.length || attempts < 2) && n < 150; ++n)
      await delay(20);
    assert.match(delivered[0]?.id ?? '', /^[a-f0-9-]{36}$/);
    const expected = { ...event, id: delivered[0]!.id };
    assert.equal(attempts, 2);
    assert.deepEqual(delivered, [expected]);
  } finally {
    await close();
  }
});

function useShortTransactionDeadline(t: TestContext) {
  const previous = process.env.DATABASE_TRANSACTION_TIMEOUT_MS;
  process.env.DATABASE_TRANSACTION_TIMEOUT_MS = '1200';
  t.after(() => {
    if (previous === undefined)
      delete process.env.DATABASE_TRANSACTION_TIMEOUT_MS;
    else process.env.DATABASE_TRANSACTION_TIMEOUT_MS = previous;
  });
}

test('idle application writer rolls back and unblocks outbox delivery at the deadline', async (t) => {
  useShortTransactionDeadline(t);
  const { app, db, close } = await createTestServer();
  t.after(close);
  const seen: DeliveredEvent[] = [];
  // The monitor can publish its own pool alert while the writer holds the outbox.
  app.get(EventBus).subscribe((event) => {
    if (event.type !== 'observability.alert.changed') seen.push(event);
  }, {
    mode: 'broadcast',
    name: 'reports.deadline',
  });
  const committed = {
    type: 'project.updated',
    payload: { projectId: 'd7d36b21-f25e-4c5c-9b03-3fa11ddb142d' },
  } as const;
  await db.pool.query('CREATE TABLE deadline_probe (label text)');
  let markWriting!: () => void;
  let finish!: () => void;
  let markFinished!: () => void;
  const writing = new Promise<void>((resolve) => {
    markWriting = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const finished = new Promise<void>((resolve) => {
    markFinished = resolve;
  });
  let callbackStarted = false;
  const writer = db.transaction(async (tx) => {
    callbackStarted = true;
    try {
      await tx.client.query('INSERT INTO deadline_probe VALUES ($1)', [
        'Запись из зависшей транзакции',
      ]);
      tx.publish({ ...committed, type: 'project.archived' });
      markWriting();
      await gate;
      await tx.client.query('INSERT INTO deadline_probe VALUES ($1)', [
        'Запись после истечения срока',
      ]);
    } finally {
      markFinished();
    }
  });
  const rejection = assert.rejects(writer, { status: 503 });
  void rejection.catch(() => undefined);
  try {
    await Promise.race([writing, writer]);
    await db.transaction(async (tx) => tx.publish(committed));
    await delay(180);
    assert.deepEqual(seen, []);
    await Promise.race([
      rejection,
      delay(2200, undefined, { ref: false }).then(() =>
        assert.fail('idle writer exceeded its transaction deadline'),
      ),
    ]);
    for (let n = 0; !seen.length && n < 80; ++n) await delay(20);
    assert.deepEqual(
      seen.map(({ type, payload }) => ({ type, payload })),
      [committed],
    );
  } finally {
    finish();
    await writer.catch(() => undefined);
    if (callbackStarted) await finished;
  }
  assert.equal((await db.pool.query('SELECT * FROM deadline_probe')).rowCount, 0);
});

test('active SQL exceeding the transaction deadline returns HTTP 503 and rolls back', async (t) => {
  useShortTransactionDeadline(t);
  const { base, db, close } = await createTestServer();
  t.after(close);
  await db.pool.query(`CREATE FUNCTION delay_setup() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_sleep(3);
      RETURN NEW;
    END $$;
    CREATE TRIGGER delay_setup AFTER INSERT ON users FOR EACH ROW EXECUTE FUNCTION delay_setup()`);
  const setup = (body: object) =>
    fetch(base + '/auth/setup', {
      method: 'POST',
      headers: {
        origin: 'http://taskcup.test',
        'x-taskcup-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify(webSetupPayload(body)),
    });
  assert.equal((await setup({ email: '?', name: '', password: '' })).status, 400);
  const admin = {
    email: 'admin@example.test',
    name: 'Марина Лебедева',
    password: 'first-long-password',
  };
  const response = await setup(admin);
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
  assert.equal((await db.pool.query('SELECT * FROM users')).rowCount, 0);
  await db.pool.query('DROP TRIGGER delay_setup ON users');
  assert.equal((await setup(admin)).status, 201);
});

test('implicit pool transaction exceeding the deadline returns HTTP 503', async (t) => {
  useShortTransactionDeadline(t);
  const { base, close } = await createTestServer();
  t.after(close);
  const blockerPool = new Pool({ connectionString: process.env.DATABASE_URL });
  const blocker = await blockerPool.connect();
  try {
    await blocker.query('BEGIN; LOCK TABLE users IN ACCESS EXCLUSIVE MODE');
    const response = await fetch(base + '/auth/setup');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await blockerPool.end();
  }
  assert.equal((await fetch(base + '/auth/setup')).status, 200);
});

test(
  'external PostgreSQL transactions expire at the database default and unblock delivery',
  { timeout: 75000 },
  async (t) => {
    const { app, db, close } = await createTestServer();
    t.after(close);
    const external = new Pool({ connectionString: process.env.DATABASE_URL });
    const [idle, active] = await Promise.all([
      external.connect(),
      external.connect(),
    ]);
    t.after(async () => {
      idle.release(true);
      active.release(true);
      await external.end();
    });
    // Consume errors from sessions PostgreSQL terminates with no active query.
    const waitForError = (client: typeof idle) =>
      new Promise<Error>((resolve) => {
        client.on('error', resolve);
      });
    const idleError = waitForError(idle);
    void waitForError(active);
    const settings = await idle.query(
      "SELECT current_setting('idle_in_transaction_session_timeout') AS idle, current_setting('transaction_timeout') AS active",
    );
    assert.deepEqual(settings.rows, [{ idle: '1min', active: '1min' }]);

    const seen: DeliveredEvent[] = [];
    // The stalled outbox legitimately opens an observability alert meanwhile.
    app.get(EventBus).subscribe((event) => { if (!event.type.startsWith('observability.')) seen.push(event); }, {
      mode: 'broadcast',
      name: 'reports.external-writers',
    });
    await db.pool.query('CREATE TABLE external_writer_probe (label text)');
    await idle.query(
      "BEGIN; INSERT INTO external_writer_probe VALUES ('Без запроса')",
    );
    await active.query(
      "BEGIN; INSERT INTO external_writer_probe VALUES ('Зависший запрос')",
    );
    const activeError = assert.rejects(active.query('SELECT pg_sleep(70)'), {
      code: '25P04',
    });
    void activeError.catch(() => undefined);
    const event = {
      type: 'project.updated',
      payload: { projectId: 'd7d36b21-f25e-4c5c-9b03-3fa11ddb142d' },
    } as const;
    await db.transaction(async (tx) => tx.publish(event));
    await delay(180);
    assert.deepEqual(seen, []);
    const error = await Promise.race([
      idleError,
      delay(65000, undefined, { ref: false }).then(() =>
        assert.fail('external idle transaction did not expire'),
      ),
    ]);
    assert.match(
      String((error as Error & { code?: string }).code),
      /^25P0[34]$/,
    );
    await activeError;
    for (let n = 0; !seen.length && n < 100; ++n) await delay(20);
    assert.deepEqual(
      seen.map(({ type, payload }) => ({ type, payload })),
      [event],
    );
    assert.equal(
      (await db.pool.query('SELECT * FROM external_writer_probe')).rowCount,
      0,
    );
  },
);

test('serialization retries share one transaction deadline', async (t) => {
  useShortTransactionDeadline(t);
  const { db, close } = await createTestServer();
  t.after(close);
  await db.pool.query(`
    CREATE SEQUENCE serialization_attempt;
    CREATE TABLE serialization_probe (label text);
    CREATE FUNCTION retry_once() RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_sleep(0.75);
      IF nextval('serialization_attempt') = 1 THEN
        RAISE EXCEPTION 'Повторите транзакцию' USING ERRCODE = '40001';
      END IF;
      INSERT INTO serialization_probe VALUES ('Сохранено после повтора');
    END $$`);
  let attempts = 0;
  await assert.rejects(
    db.transaction(async ({ client }) => {
      ++attempts;
      await client.query('SELECT retry_once()');
    }),
    { status: 503 },
  );
  assert.equal(attempts, 2);
  assert.equal(
    (await db.pool.query('SELECT * FROM serialization_probe')).rowCount,
    0,
  );
  await db.transaction(async ({ client }) => {
    await client.query(
      "INSERT INTO serialization_probe VALUES ('Новый запрос')",
    );
  });
  assert.deepEqual(
    (await db.pool.query('SELECT label FROM serialization_probe')).rows,
    [{ label: 'Новый запрос' }],
  );
});

test('PostgreSQL enforces the remaining retry time and the pool restores session settings', async (t) => {
  useShortTransactionDeadline(t);
  // Background loops borrow pooled connections too; one connection guarantees the retry reuses the prepared session.
  const previousPoolSize = process.env.DATABASE_POOL_SIZE;
  process.env.DATABASE_POOL_SIZE = '1';
  t.after(() => {
    if (previousPoolSize === undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE = previousPoolSize;
  });
  const { db, close } = await createTestServer();
  t.after(close);
  await db.onModuleDestroy();
  const session = await db.pool.connect();
  await session.query(`SET transaction_timeout='5s';
    SET idle_in_transaction_session_timeout='4s';
    CREATE TEMP TABLE retry_probe (label text)`);
  session.release();
  const settings = `SELECT current_setting('transaction_timeout') AS active,
    current_setting('idle_in_transaction_session_timeout') AS idle`;
  const baseline = [{ active: '5s', idle: '4s' }];
  let attempts = 0;
  await db.transaction(async ({ client }) => {
    ++attempts;
    await client.query(
      "INSERT INTO retry_probe VALUES ('Сохранено после повтора')",
    );
    if (attempts === 1)
      await client.query("DO $$ BEGIN RAISE SQLSTATE '40001'; END $$");
  });
  assert.equal(attempts, 2);
  assert.deepEqual((await db.pool.query(settings)).rows, baseline);
  assert.equal(
    (await db.pool.query('SELECT label FROM retry_probe')).rowCount,
    1,
  );

  // Observe PostgreSQL's timer independently of the application's fallback timer.
  const setTimeout = globalThis.setTimeout;
  const mock = t.mock.method(globalThis, 'setTimeout', ((
    callback: () => void,
    ms?: number,
    ...args: unknown[]
  ) =>
    setTimeout(
      callback,
      ms === 1200 ? 3500 : ms,
      ...args,
    )) as typeof setTimeout);
  try {
    attempts = 0;
    let serverError: unknown;
    await assert.rejects(
      db.transaction(async ({ client }) => {
        ++attempts;
        if (attempts === 1) {
          await client.query('SELECT pg_sleep(0.75)');
          await client.query("DO $$ BEGIN RAISE SQLSTATE '40001'; END $$");
        }
        try {
          await client.query('SELECT pg_sleep(0.8)');
        } catch (error) {
          serverError = error;
          throw error;
        }
      }),
      { status: 503 },
    );
    assert.equal(attempts, 2);
    assert.equal((serverError as { code?: string } | undefined)?.code, '25P04');
  } finally {
    mock.mock.restore();
  }
});
