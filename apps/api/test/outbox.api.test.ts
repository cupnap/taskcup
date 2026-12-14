import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import { EventBus, type Database } from '../src/core';
import { createOutboxApp } from './fixtures/outbox-app';
import { createTestServer } from './harness';
import type { DomainEvent } from '@taskcup/shared';

const cli = (command: string, env: Record<string, string> = {}) =>
  promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', join(__dirname, '../src/core/outbox.ts'), command],
    { env: { ...process.env, ...env }, timeout: 8000 },
  );

test('idle outbox query count does not scale with the number of subscribers', async (t) => {
  const createReplica = async () => {
    const app = await createOutboxApp();
    for (let index = 0; index < 8; index++)
      app.get(EventBus).subscribe(() => {}, { mode: 'durable', name: `idle.${index}` });
    return app;
  };
  const { close } = await createTestServer(createReplica);
  let replica: Awaited<ReturnType<typeof createReplica>> | undefined;
  t.after(async () => {
    try { await replica?.close(); }
    finally { await close(); }
  });
  replica = await createReplica();
  await replica.listen(0, '127.0.0.1');
  await delay(250);

  const query = Client.prototype.query;
  let queries = 0;
  t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    if (typeof args[0] === 'string' &&
      /outbox_(?:events|consumers|dead_letters)|pg_(?:try_advisory_lock|advisory_unlock)/.test(args[0]))
      queries++;
    return Reflect.apply(query, this, args);
  });
  await delay(600);
  t.diagnostic(`outbox idle queries in 600 ms across two replicas and eight subscribers: ${queries}`);
  assert.ok(queries <= 48, `expected at most 48 idle queries, got ${queries}`);
});

test('a committed event survives writer shutdown and reaches both durable subscriptions with one stable ID', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  await db.onModuleDestroy();
  const event = {
    type: 'project.updated',
    payload: { projectId: '2dcd7a22-c9ce-4fcd-84d1-7885ac28d6f0' },
  } as const;
  const aborted = { ...event, type: 'project.archived' } as const;
  await assert.rejects(
    db.transaction(async (tx) => {
      tx.publish(aborted);
      await tx.client.query('SELECT 1');
      throw new Error('rollback');
    }),
    /rollback/,
  );
  await assert.rejects(
    promisify(execFile)(
      process.execPath,
      [
        '--import',
        'tsx',
        join(__dirname, 'fixtures/outbox-writer.ts'),
        event.payload.projectId,
      ],
      { timeout: 10000 },
    ),
    { signal: 'SIGKILL' },
  );
  async function replica(name: string) {
    const app = await createOutboxApp();
    const seen: (DomainEvent & { id?: string })[] = [];
    app.get(EventBus).subscribe(
      (message) => {
        seen.push(message);
      },
      { mode: 'durable', name, fromBeginning: true },
    );
    await app.listen(0, '127.0.0.1');
    return { app, seen };
  }
  const a = await replica('first');
  const b = await replica('second');
  try {
    for (let n = 0; n < 100 && (!a.seen.length || !b.seen.length); ++n)
      await delay(20);
    assert.equal(a.seen.length, 1);
    assert.equal(b.seen.length, 1);
    assert.match(a.seen[0]?.id ?? '', /^[a-f0-9-]{36}$/);
    assert.deepEqual(a.seen, b.seen);
    assert.deepEqual(a.seen[0], { ...event, id: a.seen[0]!.id });
    assert.equal(
      (await db.pool.query('SELECT id FROM outbox_events')).rowCount,
      1,
    );
  } finally {
    await a.app.close();
    await b.app.close();
  }
});

import { randomUUID } from 'node:crypto';
import { appendEvents } from '../src/core/outbox';

const update = (): Extract<DomainEvent, { type: 'project.updated' }> => ({
  type: 'project.updated',
  payload: { projectId: randomUUID() },
});
async function until(check: () => boolean | Promise<boolean>, ms = 4000) {
  const end = Date.now() + ms;
  while (!(await check()) && Date.now() < end) await delay(15);
  assert.ok(await check(), 'delivery deadline exceeded');
}

async function waitForConsumers(db: Database, ...names: string[]) {
  await until(async () => {
    const { rowCount } = await db.pool.query(
      'SELECT 1 FROM outbox_consumers WHERE consumer=ANY($1)',
      [names],
    );
    return rowCount === names.length;
  });
}

test('durable replicas share one ordered stream and a stable checkpoint', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const events = Array.from({ length: 18 }, update);
  const seen: string[] = [];
  const delivered: DomainEvent[] = [];
  async function replica() {
    const app = await createOutboxApp();
    app.get(EventBus).subscribe(
      async ({ id, type, payload }) => {
        seen.push(id);
        delivered.push({ type, payload } as DomainEvent);
        await delay(15);
      },
      { mode: 'durable', name: 'reports.activity' },
    );
    await app.listen(0, '127.0.0.1');
    return app;
  }
  const replicas = await Promise.all([replica(), replica(), replica()]);
  try {
    await db.transaction(async (tx) => {
      events.forEach(tx.publish);
    });
    await until(() => seen.length >= events.length);
    await delay(350);
    assert.deepEqual(delivered, events);
    assert.equal(new Set(seen).size, events.length);
  } finally {
    await Promise.all(replicas.map((app) => app.close()));
  }
  const restarted = await replica();
  try {
    const next = update();
    await db.transaction(async (tx) => {
      tx.publish(next);
    });
    await until(() => seen.length > events.length);
    assert.deepEqual(delivered, [...events, next]);
    assert.deepEqual(
      (await db.pool.query('SELECT consumer FROM outbox_consumers')).rows,
      [{ consumer: 'reports.activity' }],
    );
  } finally {
    await restarted.close();
  }
});

test('ordered durable batches isolate a failing event and resume after its dead letter', async (t) => {
  const { app, db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const events = Array.from({ length: 6 }, update);
  const processed: string[] = [];
  const batches: string[][] = [];
  const poison = events[1]!.payload.projectId;
  const handle = (projectId: string) => {
    if (projectId === poison) throw Error('Event cannot be delivered');
    processed.push(projectId);
  };
  const name = 'reports.batches';
  app.get(EventBus).subscribe(
    (event) => { if (event.type === 'project.updated') handle(event.payload.projectId); },
    {
      mode: 'durable', name, maxAttempts: 2,
      batch: {
        size: 4,
        handle: (batch) => {
          const ids = batch.flatMap(event => event.type === 'project.updated' ? [event.payload.projectId] : []);
          batches.push(ids);
          if (ids.includes(poison)) throw Error('Cannot deliver this batch');
          ids.forEach(handle);
        },
      },
    },
  );
  await waitForConsumers(db, name);
  await db.transaction(async (tx) => { events.forEach(tx.publish); });
  await until(() => processed.length === events.length - 1);
  const ids = events.map(event => event.payload.projectId);
  assert.deepEqual(batches, [ids.slice(0, 4), ids.slice(1, 5), ids.slice(2)]);
  assert.deepEqual(processed, ids.filter(id => id !== poison));
  const {rows} = await db.pool.query(
    "SELECT payload->>'projectId' AS project,attempts FROM outbox_dead_letters WHERE consumer=$1",
    [name],
  );
  assert.deepEqual(rows, [{project: poison, attempts: 2}]);
});

test('a typed durable subscriber passes over a burst of other events and keeps its own in order with retries', async (t) => {
  const { app, db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const name = 'projects.created.audit';
  const created = (): Extract<DomainEvent, { type: 'project.created' }> => ({
    type: 'project.created', payload: { projectId: randomUUID() },
  });
  const [first, second] = [created(), created()];
  const seen: string[] = [];
  let failures = 0;
  app.get(EventBus).subscribe((event) => {
    assert.equal(event.type, 'project.created');
    if (event.payload.projectId === second.payload.projectId && failures++ === 0) throw Error('Retry the second creation');
    seen.push(event.payload.projectId);
  }, { mode: 'durable', name, maxAttempts: 3, types: ['project.created'] });
  await waitForConsumers(db, name);
  // An operation waits behind thousands of unrelated events committed just before it.
  await db.transaction(async (tx) => {
    for (let index = 0; index < 3000; index++) tx.publish(update());
    tx.publish(first);
    for (let index = 0; index < 1000; index++) tx.publish(update());
    tx.publish(second);
    for (let index = 0; index < 600; index++) tx.publish(update());
  });
  const started = performance.now();
  await until(() => seen.length === 2, 3000);
  t.diagnostic(`two typed events behind 4,600 others delivered in ${(performance.now() - started).toFixed(0)} ms`);
  assert.deepEqual(seen, [first.payload.projectId, second.payload.projectId]);
  assert.equal(failures, 2);
  // The checkpoint passes the trailing events, so retention is not held back by an idle typed consumer.
  await until(async () => (await db.pool.query(
    `SELECT 1 FROM outbox_consumers c WHERE consumer=$1 AND (c.writer_xid,c.position)=
       (SELECT writer_xid,position FROM outbox_events ORDER BY writer_xid DESC,position DESC LIMIT 1)`, [name],
  )).rowCount === 1);
  assert.throws(() => app.get(EventBus).subscribe(() => undefined, {mode: 'durable', name: 'typed.empty', types: []}),
    /name their types/);
});

test('durable isolates a failing subscriber, backs off and dead-letters the event', async (t) => {
  const { app, db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const bus = app.get(EventBus);
  const events = Array.from({ length: 5 }, update);
  const healthy: string[] = [],
    recovered: string[] = [],
    attempts: number[] = [];
  let failedId = '';
  bus.subscribe(
    (event) => {
      if (
        JSON.stringify(event.payload) === JSON.stringify(events[0]!.payload)
      ) {
        failedId = event.id;
        attempts.push(Date.now());
        throw Error('Не удалось обновить отчёт: A\0B');
      }
      recovered.push(event.id);
    },
    { mode: 'durable', name: 'reports.broken', maxAttempts: 3 },
  );
  bus.subscribe(
    (event) => {
      healthy.push(event.id);
    },
    { mode: 'durable', name: 'reports.healthy' },
  );
  await waitForConsumers(db, 'reports.broken', 'reports.healthy');
  await db.transaction(async (tx) => {
    events.forEach(tx.publish);
  });
  await until(() => healthy.length >= events.length);
  const expected = await db.pool.query<{ id: string }>(
    'SELECT id FROM outbox_events ORDER BY writer_xid,position',
  );
  assert.deepEqual(
    healthy,
    expected.rows.map((row) => row.id),
  );
  assert.ok(attempts.length < 3, 'healthy handler drains before last retry');
  await until(() => recovered.length >= events.length - 1);
  assert.deepEqual(recovered, healthy.slice(1));
  assert.equal(attempts.length, 3);
  assert.ok(attempts[2]! - attempts[1]! > attempts[1]! - attempts[0]!);
  const letters = await db.pool.query(
    'SELECT consumer,event_id,attempts,error,payload FROM outbox_dead_letters',
  );
  assert.deepEqual(letters.rows, [
    {
      consumer: 'reports.broken',
      event_id: failedId,
      attempts: 3,
      error: 'Не удалось обновить отчёт: A\\0B',
      payload: events[0]!.payload,
    },
  ]);
});

test('concurrent writers commit in reverse order without blocking or losing earlier events', async (t) => {
  const { app, db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const seen: DomainEvent[] = [];
  app.get(EventBus).subscribe(
    ({ type, payload }) => {
      seen.push({ type, payload } as DomainEvent);
    },
    { mode: 'durable', name: 'reports.order' },
  );
  await waitForConsumers(db, 'reports.order');
  const first = await db.pool.connect(),
    second = await db.pool.connect();
  const a = update(),
    b = update();
  try {
    await first.query('BEGIN');
    await appendEvents(first, [a]);
    await second.query("BEGIN; SET LOCAL lock_timeout='400ms'");
    await appendEvents(second, [b]);
    await second.query('COMMIT');
    await delay(250);
    assert.deepEqual(seen, []);
    await first.query('COMMIT');
    await until(() => seen.length >= 2);
    assert.deepEqual(seen, [a, b]);
  } finally {
    await Promise.all([first.query('ROLLBACK'), second.query('ROLLBACK')]);
    first.release();
    second.release();
  }
});

test('retention sweeps old acknowledged events in batches and preserves lagging and recent events', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  await db.onModuleDestroy();
  // A durable subscriber is offline with its last checkpoint inside this batch.
  await db.pool.query(`INSERT INTO outbox_events(type,payload,created_at)
    SELECT 'project.updated','{}',now() - interval '8 days' FROM generate_series(1,2100);
    INSERT INTO outbox_consumers(consumer,writer_xid,position)
    SELECT 'reports.offline',writer_xid,position FROM outbox_events WHERE position=2050;
    INSERT INTO outbox_consumers(consumer,writer_xid,position)
    SELECT 'reports.caughtup',writer_xid,position FROM outbox_events WHERE position=2100;
    INSERT INTO outbox_events(type,payload,created_at) VALUES('project.updated','{}',now());
    UPDATE outbox_events SET created_at=now()-interval '6 days' WHERE position=15`);
  const replica = await createOutboxApp();
  try {
    await replica.listen(0, '127.0.0.1');
    await until(
      async () =>
        (await db.pool.query('SELECT 1 FROM outbox_events')).rowCount === 52,
    );
    const result = await db.pool.query(
      'SELECT position FROM outbox_events WHERE position <= 2050',
    );
    assert.deepEqual(result.rows, [{ position: '15' }]);
  } finally {
    await replica.close();
  }
  const oldRetention = process.env.OUTBOX_RETENTION_DAYS;
  process.env.OUTBOX_RETENTION_DAYS = '5';
  const shorter = await createOutboxApp();
  try {
    await shorter.listen(0, '127.0.0.1');
    await until(
      async () =>
        (await db.pool.query('SELECT 1 FROM outbox_events')).rowCount === 51,
    );
  } finally {
    if (oldRetention === undefined) delete process.env.OUTBOX_RETENTION_DAYS;
    else process.env.OUTBOX_RETENTION_DAYS = oldRetention;
    await shorter.close();
  }
});

test('an in-flight durable handler cannot hold back later commits for another subscriber', async (t) => {
  const { db, app, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const bus = app.get(EventBus);
  let started = false;
  let finish!: () => void;
  const gate = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const events = [update(), update()];
  const seen: DomainEvent[] = [];
  bus.subscribe(
    async () => {
      started = true;
      await gate;
    },
    { mode: 'durable', name: 'report.slow' },
  );
  bus.subscribe(
    ({ type, payload }) => {
      seen.push({ type, payload } as DomainEvent);
    },
    { mode: 'durable', name: 'report.fast' },
  );
  await waitForConsumers(db, 'report.slow', 'report.fast');
  try {
    await db.transaction(async (tx) => {
      tx.publish(events[0]!);
    });
    await until(() => started);
    await db.transaction(async (tx) => {
      tx.publish(events[1]!);
    });
    await until(() => seen.length === 2, 1500);
    assert.deepEqual(seen, events);
  } finally {
    finish();
  }
});

test('each broadcast replica starts at its snapshot and includes writes still open at startup', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const openWriter = await db.pool.connect();
  const apps = await Promise.all([createOutboxApp(), createOutboxApp()]);
  const seen: DomainEvent[][] = [[], []];
  const [pending, history, live] = [update(), update(), update()] as const;
  try {
    await openWriter.query('BEGIN');
    await appendEvents(openWriter, [pending]);
    await db.transaction(async (tx) => {
      tx.publish(history);
    });
    await Promise.all(
      apps.map(async (app, index) => {
        app.get(EventBus).subscribe(
          ({ type, payload }) => {
            seen[index]!.push({ type, payload } as DomainEvent);
          },
          { mode: 'broadcast', name: 'broadcast.probe' },
        );
        await app.listen(0, '127.0.0.1');
      }),
    );
    await openWriter.query('COMMIT');
    await db.transaction(async (tx) => {
      tx.publish(live);
    });
    await until(() => seen.every((events) => events.length >= 2));
    assert.deepEqual(seen, [
      [pending, live],
      [pending, live],
    ]);
  } finally {
    await openWriter.query('ROLLBACK');
    openWriter.release();
    await Promise.all(apps.map((app) => app.close()));
  }
});

test('retention drops retired durable checkpoints and protects declarations on another live replica', async (t) => {
  const previous = process.env.OUTBOX_CONSUMER_STALE_MS;
  process.env.OUTBOX_CONSUMER_STALE_MS = '1200';
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOX_CONSUMER_STALE_MS;
    else process.env.OUTBOX_CONSUMER_STALE_MS = previous;
  });
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  await db.onModuleDestroy();
  const old = await createOutboxApp();
  const live = await createOutboxApp();
  old.get(EventBus).subscribe(() => undefined, {
    mode: 'durable',
    name: 'reports.renamed',
  });
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let liveStarted = false;
  const retire = live.get(EventBus).subscribe(
    () => {
      liveStarted = true;
      return gate;
    },
    { mode: 'durable', name: 'reports.current' },
  );
  try {
    await old.init();
    await old.close();
    await live.init();
    await db.pool.query(`INSERT INTO outbox_events(type,payload,created_at)
      SELECT 'project.updated',jsonb_build_object('label','Задача ' || n),
             now() - interval '8 days' FROM generate_series(1,2100) n`);
    await until(() => liveStarted);
    const sweep = await createOutboxApp();
    try {
      await sweep.init();
      await until(async () => {
        const { rows } = await db.pool.query(
          'SELECT consumer FROM outbox_consumers ORDER BY consumer',
        );
        return rows.length === 1 && rows[0]?.consumer === 'reports.current';
      }, 2800);
      const refreshed = await db.pool.query<{ fresh: boolean }>(`
        SELECT last_seen_at > now() - interval '1200 milliseconds' AS fresh
        FROM outbox_consumers WHERE consumer='reports.current'`);
      assert.equal(refreshed.rows[0]?.fresh, true);
      assert.equal(
        (await db.pool.query('SELECT 1 FROM outbox_events')).rowCount,
        2100,
      );
      retire();
      resume();
      await until(async () => {
        const {
          rows: [remaining],
        } = await db.pool.query(`SELECT
          (SELECT count(*) FROM outbox_consumers) AS consumers,
          (SELECT count(*) FROM outbox_events) AS events`);
        return remaining?.consumers === '0' && remaining?.events === '0';
      });
    } finally {
      await sweep.close();
    }
  } finally {
    resume();
    await live.close();
  }
});

test('dead letter retention purges old failures in batches and keeps recent failures', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  await db.onModuleDestroy();
  await db.pool
    .query(`INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error,failed_at)
    SELECT 'reports.retired',gen_random_uuid(),'project.updated','{}',3,'Отчёт недоступен',
           now() - interval '60 days' FROM generate_series(1,2100);
    INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error)
    VALUES ('reports.current',gen_random_uuid(),'project.updated','{}',1,'Сервис занят')`);
  const sweep = await createOutboxApp();
  try {
    await sweep.init();
    await until(async () => {
      const { rows } = await db.pool.query(
        'SELECT consumer FROM outbox_dead_letters',
      );
      return rows.length === 1 && rows[0]?.consumer === 'reports.current';
    }, 1800);
  } finally {
    await sweep.close();
  }
});

test('outbox operator commands report lag and retry only targeted dead letters with their original IDs', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  await db.onModuleDestroy();
  await db.pool.query(`
    INSERT INTO outbox_consumers(consumer,position) VALUES('reports.waiting',0);
    INSERT INTO outbox_events(type,payload) VALUES ('project.updated','{}');
    INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error)
    SELECT consumer,gen_random_uuid(),'project.updated','{}',1,'Сервис занят'
    FROM unnest(ARRAY['reports.current','reports.current','reports.other']) consumer`);
  const {
    rows: [first, second, other],
  } = await db.pool.query<{
    id: string;
    event_id: string;
  }>('SELECT id,event_id FROM outbox_dead_letters ORDER BY id');
  const { stdout } = await cli('status');
  assert.match(stdout, /pending_events/);
  assert.match(stdout, /'reports\.waiting'[^\n]*'1'/);
  assert.match(stdout, /Сервис занят/);
  await assert.rejects(cli('retry', { ID: 'чужой id' }), /positive bigint/);
  await assert.rejects(cli('retry', { ID: '9007199254740993' }), /not found/);
  await assert.rejects(
    cli('retry-all', { SUBSCRIBER: 'отчёты.несуществующий' }),
    { code: 1, stderr: /Unknown durable subscriber/ },
  );
  assert.match(
    (await cli('retry-all', { SUBSCRIBER: 'reports.waiting' })).stdout,
    /queued: 0/,
  );
  await cli('retry', { ID: first!.id });
  await cli('retry', { ID: first!.id });
  const replica = await createOutboxApp();
  const replayed: string[] = [];
  let recovered = false;
  replica.get(EventBus).subscribe(
    (event) => {
      replayed.push(event.id);
      if (event.id === second!.event_id && !recovered)
        throw Error('Сервис ещё недоступен');
    },
    { mode: 'durable', name: 'reports.current', maxAttempts: 2 },
  );
  try {
    await replica.init();
    await until(() => replayed.length >= 1);
    assert.deepEqual(replayed, [first!.event_id]);
    await cli('retry-all', { SUBSCRIBER: 'reports.current' });
    await until(async () => {
      const { rows } = await db.pool.query(
        `SELECT error FROM outbox_dead_letters
         WHERE id=$1 AND attempts=2 AND retry_at IS NULL`,
        [second!.id],
      );
      return rows[0]?.error === 'Сервис ещё недоступен';
    });
    recovered = true;
    await cli('retry-all', { SUBSCRIBER: 'reports.current' });
    await until(
      async () =>
        (await db.pool.query('SELECT 1 FROM outbox_dead_letters')).rowCount ===
        1,
    );
    assert.deepEqual(replayed, [
      first!.event_id,
      second!.event_id,
      second!.event_id,
      second!.event_id,
    ]);
    assert.deepEqual(
      (await db.pool.query('SELECT id FROM outbox_dead_letters')).rows,
      [{ id: other!.id }],
    );
  } finally {
    await replica.close();
  }
});

function handlerTimeout(t: TestContext, ms: number) {
  const previous = process.env.OUTBOX_HANDLER_TIMEOUT_MS;
  process.env.OUTBOX_HANDLER_TIMEOUT_MS = String(ms);
  t.after(() => {
    if (previous === undefined) delete process.env.OUTBOX_HANDLER_TIMEOUT_MS;
    else process.env.OUTBOX_HANDLER_TIMEOUT_MS = previous;
  });
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test('outbox status identifies the holder and release transfers delivery to a healthy replica', async (t) => {
  handlerTimeout(t, 120);
  const { db, app, close } = await createTestServer(createOutboxApp);
  const replica = await createOutboxApp();
  const hanging = deferred();
  const name = 'reports.release';
  const config = { mode: 'durable', name } as const;
  const replayId = randomUUID();
  const started: string[] = [];
  const seen: string[] = [];
  app.get(EventBus).subscribe((event) => {
    started.push(event.id);
    return hanging.promise;
  }, config);
  replica.get(EventBus).subscribe((event) => seen.push(event.id), config);
  try {
    await waitForConsumers(db, name);
    await db.transaction(async (tx) => tx.publish(update()));
    await until(() => started.length === 1);
    await db.pool.query(
      `
      INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error,retry_at)
      VALUES($1,$2,'project.updated','{}',1,'Отчёт недоступен',now())`,
      [name, replayId],
    );
    await until(() => started.length === 2);
    assert.equal(started[1], replayId);
    await replica.init();
    const { rows: backends } = await db.pool.query<{ pid: number }>(
      `SELECT pid FROM pg_locks WHERE locktype='advisory' AND granted
       AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`,
    );
    const { stdout } = await cli('status');
    for (const column of ['backend_pid', 'replica', 'acquired_at', 'event_id'])
      assert.match(stdout, new RegExp(column));
    const pids = started.map((id) => {
      const holder = stdout
        .split('\n')
        .find((line) => line.includes(name) && line.includes(id));
      assert.ok(
        holder,
        'status must show the subscriber and its current event',
      );
      assert.match(holder, /'[^' ]+:\d+\/[a-f0-9]{8}'/);
      assert.match(holder, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/);
      const backend = backends.find(({ pid }) =>
        holder.split('│').some((cell) => cell.trim() === String(pid)),
      );
      assert.ok(backend, 'status must show the PostgreSQL backend PID');
      return backend.pid;
    });
    assert.notEqual(pids[0], pids[1]);
    assert.deepEqual(seen, []);
    const released = await cli('release', { SUBSCRIBER: name });
    for (const pid of pids)
      assert.match(
        released.stdout,
        new RegExp('Terminated outbox backend ' + pid),
      );
    await until(() => seen.length === 2);
    assert.deepEqual(new Set(seen), new Set(started));
    assert.equal(
      (
        await db.pool.query(
          'SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND pid=ANY($1::integer[])',
          [pids],
        )
      ).rowCount,
      0,
    );
    await assert.rejects(cli('release', { SUBSCRIBER: '' }), {
      code: 1,
      stderr: /SUBSCRIBER is required/,
    });
    await assert.rejects(
      cli('release', { SUBSCRIBER: "несуществующий' OR true" }),
      { code: 1, stderr: /Unknown durable subscriber/ },
    );
    await assert.rejects(cli('release', { SUBSCRIBER: name }), {
      code: 1,
      stderr: /No active delivery session/,
    });
    await db.transaction(async (tx) => tx.publish(update()));
    await until(() => seen.length === 3);
    assert.equal(
      started.length,
      2,
      'neither lane can restart its abandoned callback',
    );
    assert.equal(
      (await db.pool.query('SELECT 1 FROM outbox_dead_letters')).rowCount,
      0,
    );
  } finally {
    hanging.resolve();
    await replica.close();
    await close();
  }
});

test('API health returns 503 after the durable hard deadline and recovers when the callback settles', async (t) => {
  handlerTimeout(t, 350);
  const { db, app, base, close } = await createTestServer(createOutboxApp);
  const hanging = deferred();
  const name = 'reports.health';
  let signal: AbortSignal | undefined;
  app.get(EventBus).subscribe(
    (_event, received) => {
      signal = received;
      return hanging.promise;
    },
    { mode: 'durable', name },
  );
  const health = () => fetch(base + '/health');
  try {
    assert.equal((await health()).status, 200);
    assert.equal((await fetch(base + '/health/несуществующий')).status, 404);
    await waitForConsumers(db, name);
    await db.transaction(async (tx) => tx.publish(update()));
    await until(() => signal?.aborted === true);
    assert.equal(
      (await health()).status,
      200,
      'the soft deadline leaves the replica healthy',
    );
    await until(async () => (await health()).status === 503);
    const response = await health();
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.code, 'SERVICE_UNAVAILABLE');
    await cli('release', { SUBSCRIBER: name });
    assert.equal(
      (await health()).status,
      503,
      'the callback still runs after its SQL session is released',
    );
    hanging.resolve();
    await until(async () => (await health()).status === 200);
  } finally {
    hanging.resolve();
    await close();
  }
});

test('hung durable handler keeps the cluster lock until its session closes', async (t) => {
  handlerTimeout(t, 120);
  const { db, app, close } = await createTestServer(createOutboxApp);
  const replica = await createOutboxApp();
  const hanging = deferred();
  const started: string[] = [];
  const drained: string[] = [];
  const signals: AbortSignal[] = [];
  const log = t.mock.method(Logger, 'error', () => undefined);
  const config = {
    mode: 'durable',
    name: 'reports.stuck',
    maxAttempts: 2,
  } as const;
  app.get(EventBus).subscribe((event, signal) => {
    started.push(event.id);
    signals.push(signal);
    return hanging.promise;
  }, config);
  replica.get(EventBus).subscribe((event) => drained.push(event.id), config);
  try {
    await waitForConsumers(db, config.name);
    await db.transaction(async (tx) => {
      [update(), update()].forEach(tx.publish);
    });
    await until(() => started.length > 0);
    await replica.init();
    const { rows } = await db.pool.query<{ id: string }>(
      'SELECT id FROM outbox_events ORDER BY writer_xid,position',
    );
    await delay(550);
    assert.deepEqual(
      started,
      [rows[0]!.id],
      'the first handler is still running',
    );
    assert.deepEqual(drained, [], 'another replica must wait for the session');
    assert.equal(signals[0]?.aborted, true);
    assert.ok(
      log.mock.calls.some(({ arguments: [message] }) =>
        /reports\.stuck.*240 ms/.test(String(message)),
      ),
    );
    assert.equal(
      (await db.pool.query('SELECT 1 FROM outbox_dead_letters')).rowCount,
      0,
    );
    await db.onModuleDestroy();
    await until(() => drained.length === 2);
    assert.deepEqual(
      drained,
      rows.map(({ id }) => id),
    );
  } finally {
    hanging.resolve();
    await replica.close();
    await close();
  }
});

test('durable handler success after the soft deadline advances the checkpoint without a retry', async (t) => {
  handlerTimeout(t, 350);
  const { db, app, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const events = [update(), update()];
  const seen: DomainEvent[] = [];
  let aborted = false;
  app.get(EventBus).subscribe(
    async ({ type, payload }, signal) => {
      seen.push({ type, payload } as DomainEvent);
      if (seen.length !== 1) return;
      await delay(390);
      aborted = signal?.aborted ?? false;
    },
    { mode: 'durable', name: 'reports.late', maxAttempts: 1 },
  );
  await waitForConsumers(db, 'reports.late');
  await db.transaction(async (tx) => events.forEach(tx.publish));
  await until(() => seen.length === 2);
  assert.deepEqual(seen, events);
  assert.equal(
    (await db.pool.query('SELECT 1 FROM outbox_dead_letters')).rowCount,
    0,
  );
  assert.equal(aborted, true, 'the handler must receive the timeout signal');
});

test('30 due dead letters with a hung replay handler leave live delivery under one second', async (t) => {
  handlerTimeout(t, 180);
  const { db, app, close } = await createTestServer(createOutboxApp);
  const replica = await createOutboxApp();
  const hanging = deferred();
  const attempted: string[] = [];
  const live = update();
  const deliveries: number[] = [];
  const name = 'reports.replay';
  await db.pool.query(
    `INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error,retry_at)
    SELECT $1,gen_random_uuid(),'project.updated',jsonb_build_object('label','Просроченный отчёт ' || n),
           1,'Недоступен',now() FROM generate_series(1,30) n`,
    [name],
  );
  try {
    for (const instance of [app, replica]) {
      instance.get(EventBus).subscribe(
        async (event) => {
          if (
            event.type === live.type &&
            event.payload.projectId === live.payload.projectId
          ) {
            deliveries.push(performance.now());
            return;
          }
          attempted.push(event.id);
          await hanging.promise;
        },
        { mode: 'durable', name, maxAttempts: 1 },
      );
    }
    await replica.init();
    await until(() => attempted.length > 0);
    const committedAt = performance.now();
    await db.transaction(async (tx) => tx.publish(live));
    await delay(1000);
    const [deliveredAt] = deliveries;
    assert.ok(
      deliveredAt !== undefined && deliveredAt - committedAt < 1000,
      'live event must arrive in under one second while replay is hung',
    );
    assert.equal(
      attempted.length,
      1,
      'the replicas must share a single in-flight replay',
    );
    assert.equal(deliveries.length, 1);
    t.diagnostic(
      `Live delivery with 30 due letters: ${Math.round(deliveredAt - committedAt)} ms`,
    );
  } finally {
    hanging.resolve();
    await replica.close();
    await close();
  }
});

test('broadcast replicas log failures once and continue with no dead letters or replays', async (t) => {
  const { db, app, close } = await createTestServer(createOutboxApp);
  const replica = await createOutboxApp();
  const name = 'realtime.probe';
  const log = t.mock.method(Logger, 'warn', () => undefined);
  const attempted: string[][] = [[], []];
  const [failed, live] = [update(), update()] as const;
  await db.pool.query(
    `INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error,retry_at)
    VALUES($1,gen_random_uuid(),'project.updated','{}',1,'Старое уведомление',now())`,
    [name],
  );
  try {
    for (const [index, instance] of [app, replica].entries()) {
      instance.get(EventBus).subscribe(
        (event) => {
          attempted[index]!.push(event.id);
          if (JSON.stringify(event.payload) === JSON.stringify(failed.payload))
            throw Error('Не удалось отправить обновление');
        },
        { mode: 'broadcast', name, maxAttempts: 3 },
      );
    }
    await replica.init();
    await db.transaction(async (tx) => [failed, live].forEach(tx.publish));
    const expected = await db.pool.query<{ id: string }>(
      'SELECT id FROM outbox_events ORDER BY writer_xid,position',
    );
    await until(() =>
      attempted.every((events) => events.includes(expected.rows[1]!.id)),
    );
    assert.deepEqual(
      attempted,
      [0, 1].map(() => expected.rows.map(({ id }) => id)),
    );
    assert.equal(
      log.mock.calls.filter(({ arguments: [message] }) =>
        String(message).includes('Не удалось отправить обновление'),
      ).length,
      2,
    );
    assert.deepEqual(
      (await db.pool.query('SELECT error FROM outbox_dead_letters')).rows,
      [{ error: 'Старое уведомление' }],
    );
  } finally {
    await replica.close();
    await close();
  }
});

test('new and recreated durable subscriptions skip committed history unless fromBeginning is explicit', async (t) => {
  const { db, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const past = update();
  const pending = update();
  const next = update();
  const writer = await db.pool.connect();
  const replica = await createOutboxApp();
  const name = 'reports.recreated';
  const fresh: DomainEvent[] = [];
  const recreated: DomainEvent[] = [];
  const fromBeginning: DomainEvent[] = [];
  const collect =
    (target: DomainEvent[]) =>
    ({ type, payload }: DomainEvent) =>
      target.push({ type, payload } as DomainEvent);
  try {
    await writer.query('BEGIN');
    await appendEvents(writer, [pending]);
    await db.transaction(async (tx) => tx.publish(past));
    await db.pool.query(
      "INSERT INTO outbox_consumers(consumer,position,last_seen_at) VALUES($1,0,now()-interval '2 days')",
      [name],
    );
    const sweep = await createOutboxApp();
    try {
      await sweep.init();
      await until(
        async () =>
          !(
            await db.pool.query(
              'SELECT 1 FROM outbox_consumers WHERE consumer=$1',
              [name],
            )
          ).rowCount,
      );
    } finally {
      await sweep.close();
    }
    const bus = replica.get(EventBus);
    bus.subscribe(collect(fresh), { mode: 'durable', name: 'reports.fresh' });
    bus.subscribe(collect(recreated), { mode: 'durable', name });
    bus.subscribe(collect(fromBeginning), {
      mode: 'durable',
      name: 'reports.history',
      fromBeginning: true,
    });
    await replica.init();
    await writer.query('COMMIT');
    await db.transaction(async (tx) => tx.publish(next));
    await until(() =>
      [fresh, recreated, fromBeginning].every((items) =>
        items.some(
          (item) =>
            item.type === next.type &&
            item.payload.projectId === next.payload.projectId,
        ),
      ),
    );
    assert.deepEqual(fresh, [pending, next]);
    assert.deepEqual(recreated, [pending, next]);
    assert.deepEqual(fromBeginning, [pending, past, next]);
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    await replica.close();
  }
});

test('cleanup keeps a stale durable checkpoint while its handler holds the session lock', async (t) => {
  const { db, app, close } = await createTestServer(createOutboxApp);
  t.after(close);
  const gate = deferred();
  let started = false;
  const name = 'reports.locked';
  const unsubscribe = app.get(EventBus).subscribe(
    () => {
      started = true;
      return gate.promise;
    },
    { mode: 'durable', name },
  );
  const rows = () =>
    db.pool.query<{ consumer: string }>(
      'SELECT consumer FROM outbox_consumers',
    );
  const sweep = await createOutboxApp();
  try {
    await waitForConsumers(db, name);
    await db.transaction(async (tx) => tx.publish(update()));
    await until(() => started);
    unsubscribe();
    await db.pool
      .query(`UPDATE outbox_consumers SET last_seen_at=now()-interval '2 days';
      INSERT INTO outbox_consumers(consumer,position,last_seen_at)
      VALUES('reports.unlocked',0,now()-interval '2 days')`);
    await sweep.init();
    await until(async () =>
      (await rows()).rows.every(
        ({ consumer }) => consumer !== 'reports.unlocked',
      ),
    );
    assert.deepEqual((await rows()).rows, [{ consumer: name }]);
    gate.resolve();
    await until(async () =>
      Boolean(
        (
          await db.pool.query(
            'SELECT 1 FROM outbox_consumers WHERE consumer=$1 AND position>0',
            [name],
          )
        ).rowCount,
      ),
    );
    const secondSweep = await createOutboxApp();
    try {
      await secondSweep.init();
      await until(async () => !(await rows()).rowCount);
    } finally {
      await secondSweep.close();
    }
  } finally {
    gate.resolve();
    await sweep.close();
  }
});
