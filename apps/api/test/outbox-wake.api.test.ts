import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, writeFile } from 'node:fs/promises';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, Pool, type QueryResult } from 'pg';
import type { DeliveredEvent } from '@taskcup/shared';
import { appendEvents, OutboxDispatcher } from '../src/core/outbox';
import { pruneOutbox } from '../src/core/outbox/storage';
import { outboxSafetyPollMs } from '../src/core/outbox/subscriber';
import type { Handler, Subscription } from '../src/core/outbox/subscription';
import { createOutboxApp } from './fixtures/outbox-app';
import { createTestServer } from './harness';

const fastWakeMs = 400;
const listenSql = 'LISTEN taskcup_outbox_events';
// Include timer granularity and one round of PostgreSQL calls at the safety deadline.
const recoveryMs = outboxSafetyPollMs + 100;
const update = () => ({
  type: 'project.updated',
  payload: { projectId: randomUUID() },
}) as const;
const durable = (name: string) => ({ mode: 'durable', name, fromBeginning: true }) as const;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function until(check: () => boolean | Promise<boolean>, ms: number, message: string) {
  const end = performance.now() + ms;
  while (!(await check())) {
    assert.ok(performance.now() < end, message);
    await delay(5);
  }
}

async function fixture(t: TestContext) {
  const { db, close } = await createTestServer(createOutboxApp);
  const cleanup: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    try {
      await Promise.all(cleanup.map((finish) => finish()));
    } finally {
      await close();
    }
  });
  function replica(applicationName?: string, connectionString = db.pool.options.connectionString) {
    const bus = new OutboxDispatcher();
    const pool = new Pool({ ...db.pool.options, connectionString, application_name: applicationName });
    pool.on('error', () => undefined);
    cleanup.push(async () => {
      try {
        await bus.stop();
      } finally {
        await pool.end();
      }
    });
    return {
      bus, pool,
      start: () => bus.start(pool),
      collect(config: Subscription, onEvent?: Handler) {
        const seen: DeliveredEvent[] = [];
        bus.subscribe((event, signal) => {
          seen.push(event);
          return onEvent?.(event, signal);
        }, config);
        return seen;
      },
    };
  }
  return {
    db,
    async publish(...events: ReturnType<typeof update>[]) {
      const client = await db.pool.connect();
      try {
        await appendEvents(client, events);
      } finally {
        client.release();
      }
    },
    cleanup,
    replica,
  };
}

const payloads = (seen: DeliveredEvent[]) => seen.map((event) => event.payload);
const isHeadRead = (sql: unknown) => typeof sql === 'string' && sql.includes('ORDER BY writer_xid DESC');

test('direct outbox inserts wake delivery on commit and emit no wake on rollback', async (t) => {
  const { db, replica } = await fixture(t);
  const reader = replica();
  const seen = reader.collect(durable('outbox.insert_notification'));
  let headReads = 0;
  const query = reader.pool.query;
  t.mock.method(reader.pool, 'query', (...args: unknown[]) => {
    if (isHeadRead(args[0])) ++headReads;
    return Reflect.apply(query, reader.pool, args);
  });
  await reader.start();
  await until(() => headReads > 0, fastWakeMs, 'the listener did not establish its baseline');
  const baseline = headReads;
  const writer = await db.pool.connect();
  const first = update();
  const second = update();
  try {
    await writer.query('BEGIN');
    await writer.query('INSERT INTO outbox_events(type,payload) VALUES($1,$2)', [first.type, update().payload]);
    await delay(120);
    assert.equal(headReads, baseline, 'an open insert transaction must not notify');
    await writer.query('ROLLBACK');
    await delay(120);
    assert.equal(headReads, baseline, 'an aborted insert must not notify');
    assert.equal(seen.length, 0);

    await writer.query('BEGIN');
    const { rows } = await writer.query<{ id: string }>(
      'INSERT INTO outbox_events(type,payload) VALUES($1,$2),($1,$3) RETURNING id',
      [first.type, first.payload, second.payload],
    );
    await writer.query('COMMIT');
    await until(() => seen.length >= 2, fastWakeMs, 'the committed pair did not wake delivery');
    assert.deepEqual(payloads(seen), [first.payload, second.payload]);
    assert.deepEqual(seen.map(({ id }) => id), rows.map(({ id }) => id));
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
});

test('outbox remembers a wake between a subscriber reading and going to sleep', async (t) => {
  const { publish, replica } = await fixture(t);
  const reader = replica();
  const witness = reader.collect({ mode: 'broadcast', name: 'outbox.race.witness' });
  const resume = deferred();
  let observed = false;
  let armed = false;
  let paused = false;
  const query = reader.pool.query;
  t.mock.method(reader.pool, 'query', (...args: unknown[]) => {
    const result = Reflect.apply(query, reader.pool, args) as Promise<QueryResult>;
    const sql = args[0];
    if (typeof sql !== 'string') return result;
    if (isHeadRead(sql)) return result.then((read) => {
      observed = true;
      return read;
    });
    if (!armed || paused || !sql.includes('pg_visible_in_snapshot')
        || !sql.includes('FROM outbox_events')) return result;
    return result.then(async (read) => {
      if (read.rowCount !== 0 || paused) return read;
      paused = true;
      await resume.promise;
      return read;
    });
  });
  const first = update();
  const second = update();
  try {
    await reader.start();
    await until(() => observed, fastWakeMs, 'the watcher did not establish its baseline');
    await delay(100);
    armed = true;
    const racing = reader.collect({ mode: 'broadcast', name: 'outbox.race.waiting' });
    await until(() => paused, fastWakeMs, 'the first subscriber did not finish its read');
    await publish(first);
    await until(() => witness.length === 1, fastWakeMs, 'the witness missed the first wake');
    await publish(second);
    await until(() => witness.length === 2, fastWakeMs, 'the witness missed the second wake');
    assert.equal(racing.length, 0);
    resume.resolve();
    await until(() => racing.length === 2, fastWakeMs, 'the wake was lost before the subscriber slept');
    assert.deepEqual(payloads(racing), [first.payload, second.payload]);
    assert.deepEqual(racing, witness);
  } finally {
    resume.resolve();
  }
});

test('an unrelated transaction releases both committed events when xmin advances', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const reader = replica();
  const seen = reader.collect(durable('outbox.xmin'));
  await reader.start();
  const blocker = await db.pool.connect();
  const first = update();
  const second = update();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_current_xact_id()');
    await publish(first);
    await publish(second);
    await delay(250);
    assert.equal(seen.length, 0, 'an unrelated writer still holds xmin');
    await blocker.query('COMMIT');
    await until(() => seen.length >= 2, fastWakeMs, 'xmin advanced without waking the subscriber');
    assert.deepEqual(payloads(seen), [first.payload, second.payload]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('outbox notifications preserve the visibility check interval while xmin is held', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const reader = replica();
  const seen = reader.collect(durable('outbox.contended_xmin'));
  const query = reader.pool.query;
  let headReads = 0;
  t.mock.method(reader.pool, 'query', (...args: unknown[]) => {
    if (isHeadRead(args[0])) ++headReads;
    return Reflect.apply(query, reader.pool, args);
  });
  await reader.start();
  await until(() => headReads > 0, fastWakeMs, 'the watcher did not establish its baseline');
  const blocker = await db.pool.connect();
  const events = Array.from({length: 20}, update);
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_current_xact_id()');
    const baseline = headReads;
    const started = performance.now();
    for (const event of events) {
      await publish(event);
      await delay(8);
    }
    const elapsed = performance.now() - started;
    const reads = headReads - baseline;
    t.diagnostic(`${reads} visibility checks over ${Math.round(elapsed)} ms`);
    assert.ok(reads > 0);
    assert.ok(reads <= Math.ceil(elapsed / 80) + 2, 'wakes bypassed the visibility check interval');
    assert.equal(seen.length, 0, 'an unrelated writer still holds xmin');
    const released = performance.now();
    await blocker.query('COMMIT');
    await until(() => seen.length === events.length, fastWakeMs, 'xmin advanced without waking the subscriber');
    t.diagnostic(`delivery completed in ${Math.round(performance.now() - released)} ms after xmin advanced`);
    assert.deepEqual(payloads(seen), events.map(({payload}) => payload));
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('a survivor delivers the pending pair when the lock holder is killed', async (t) => {
  const { publish, replica, cleanup } = await fixture(t);
  const name = 'outbox.killed_holder';
  const child = fork(join(__dirname, 'fixtures/outbox-holder.ts'), [name], {
    execArgv: ['--import', 'tsx'],
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const exited = once(child, 'exit');
  cleanup.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
  });
  const started = once(child, 'message', { signal: AbortSignal.timeout(10000) });
  const first = update();
  const second = update();
  await publish(first);
  const [firstId] = await started;
  const survivor = replica();
  const seen = survivor.collect(durable(name));
  await survivor.start();
  await publish(second);
  await delay(250);
  assert.equal(seen.length, 0, 'the survivor must wait while the first callback owns the lock');
  assert.equal(child.kill('SIGKILL'), true);
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  await until(() => seen.length >= 2, recoveryMs, 'the survivor did not recover the delivery lock');
  assert.deepEqual(payloads(seen), [first.payload, second.payload]);
  assert.equal(seen[0]?.id, firstId);
  assert.notEqual(seen[1]?.id, firstId);
});

test('outbox notifications preserve the retry interval when another replica holds the live lock', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const name = 'outbox.contended_wakes';
  const reader = replica();
  const delivered = reader.collect(durable(name));
  const witness = reader.collect({ mode: 'broadcast', name: `${name}.witness` });
  const holder = await db.pool.connect();
  let attempts = 0;
  const query = Client.prototype.query;
  t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    if (typeof args[0] === 'string' && args[0].includes('pg_try_advisory_lock') &&
        Array.isArray(args[1]) && args[1][0] === name) ++attempts;
    return Reflect.apply(query, this, args);
  });
  try {
    await holder.query('SELECT pg_advisory_lock(hashtextextended($1,834275))', [name]);
    await reader.start();
    const count = 20;
    const started = performance.now();
    for (let index = 0; index < count; ++index) {
      await publish(update());
      await until(() => witness.length > index, fastWakeMs, 'the witness missed a wake');
    }
    const elapsed = performance.now() - started;
    t.diagnostic(`${attempts} advisory lock attempts over ${Math.round(elapsed)} ms`);
    assert.ok(attempts > 0);
    assert.ok(attempts <= Math.ceil(elapsed / 80) + 2, 'wakes bypassed the advisory lock retry interval');
    assert.equal(delivered.length, 0);
    await holder.query('SELECT pg_advisory_unlock(hashtextextended($1,834275))', [name]);
    await until(() => delivered.length === count, fastWakeMs, 'delivery stalled after the lock was released');
    assert.deepEqual(delivered, witness);
  } finally {
    holder.release(true);
  }
});

test('the watcher and an 80 ms legacy poller share the same lock and checkpoint', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const name = 'outbox.rolling';
  await db.pool.query("INSERT INTO outbox_consumers(consumer,writer_xid,position) VALUES($1,'0',0)", [name]);
  const legacySession = await db.pool.connect();
  const resumeLegacy = deferred();
  const legacyEvents: DeliveredEvent[] = [];
  let stopping = false;
  const legacy = (async () => {
    while (!stopping) {
      // This replica uses the old SQL protocol and polls without the watcher.
      const { rows: [claim] } = await legacySession.query<{ locked: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1,834275)) AS locked', [name],
      );
      if (claim?.locked) {
        try {
          const { rows: [event] } = await legacySession.query<DeliveredEvent & { writer_xid: string; position: string }>(
            `SELECT e.writer_xid,e.position,e.id,e.type,e.payload
             FROM outbox_events e CROSS JOIN outbox_consumers c
             WHERE c.consumer=$1 AND (e.writer_xid,e.position)>(c.writer_xid,c.position)
               AND e.writer_xid < pg_snapshot_xmin(pg_current_snapshot())
               AND (c.retry_at IS NULL OR c.retry_at <= clock_timestamp())
             ORDER BY e.writer_xid,e.position LIMIT 1`, [name],
          );
          if (event) {
            const { writer_xid, position, ...delivered } = event;
            legacyEvents.push(delivered);
            await resumeLegacy.promise;
            await legacySession.query(
              `UPDATE outbox_consumers SET writer_xid=$2,position=$3,attempts=0,retry_at=NULL
               WHERE consumer=$1`, [name, writer_xid, position],
            );
          }
        } finally {
          await legacySession.query('SELECT pg_advisory_unlock(hashtextextended($1,834275))', [name]);
        }
      }
      if (!stopping) await delay(80);
    }
  })();
  void legacy.catch(() => undefined);
  const first = update();
  const second = update();
  try {
    await publish(first);
    await until(() => legacyEvents.length === 1, fastWakeMs, 'the legacy replica did not claim the first event');
    const newReader = replica();
    const seen = newReader.collect(durable(name));
    await newReader.start();
    await publish(second);
    await delay(250);
    assert.equal(seen.length, 0, 'the new replica must honor the legacy lock');
    stopping = true;
    resumeLegacy.resolve();
    await legacy;
    await until(() => seen.length === 1, recoveryMs, 'the new replica did not resume the legacy checkpoint');
    assert.deepEqual(payloads(legacyEvents), [first.payload]);
    assert.deepEqual(payloads(seen), [second.payload]);
  } finally {
    stopping = true;
    resumeLegacy.resolve();
    try {
      await legacy;
    } finally {
      legacySession.release();
    }
  }
});

test('a survivor honors retry_at after the replica that scheduled it stops', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const name = 'outbox.retry_handoff';
  const primary = replica();
  const failing = deferred();
  let attempts = 0;
  primary.bus.subscribe(async () => {
    ++attempts;
    if (attempts === 3) await failing.promise;
    throw Error('temporary failure');
  }, { ...durable(name), maxAttempts: 4 });
  const first = update();
  const second = update();
  try {
    await primary.start();
    await publish(first);
    await until(() => attempts === 3, recoveryMs, 'the primary did not reach the third attempt');
    const survivor = replica();
    const handledAt: number[] = [];
    const seen = survivor.collect(durable(name), () => handledAt.push(Date.now()));
    await survivor.start();
    await publish(second);
    failing.resolve();
    let retryAt: string | undefined;
    await until(async () => {
      const { rows: [state] } = await db.pool.query<{ retry_at: string }>(
        `SELECT extract(epoch FROM retry_at)*1000 AS retry_at
         FROM outbox_consumers WHERE consumer=$1 AND attempts=3`, [name],
      );
      retryAt = state?.retry_at;
      return retryAt !== undefined;
    }, fastWakeMs, 'the failure did not persist its retry deadline');
    await primary.bus.stop();
    await until(() => seen.length >= 2, Math.max(0, Number(retryAt) - Date.now()) + recoveryMs,
      'the survivor did not deliver the scheduled retry and its successor');
    assert.deepEqual(payloads(seen), [first.payload, second.payload]);
    assert.ok(handledAt[0]! + 1 >= Number(retryAt), 'the survivor retried before retry_at');
    assert.ok(handledAt[0]! <= Number(retryAt) + recoveryMs, 'the survivor exceeded the safety deadline');
    assert.equal(attempts, 3);
  } finally {
    failing.resolve();
  }
});

test('the watcher reconnects after its backend is terminated and wakes delivery', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const application = 'outbox_watcher_reconnect';
  const reader = replica(application);
  const seen = reader.collect(durable('outbox.reconnect'));
  const resume = deferred();
  let pauseListen = false;
  let listeningPaused = false;
  const query = Client.prototype.query;
  t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
    if (pauseListen && args[0] === listenSql) {
      listeningPaused = true;
      return resume.promise.then(() => Reflect.apply(query, this, args) as Promise<QueryResult>);
    }
    return Reflect.apply(query, this, args);
  });
  const watchPid = async () => (await db.pool.query<{ pid: number }>(
    `SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND application_name=$1
     AND query=$2 AND state='idle'`, [application, listenSql],
  )).rows[0]?.pid;
  const first = update();
  const second = update();
  try {
    await reader.start();
    let oldPid: number | undefined;
    await until(async () => (oldPid = await watchPid()) !== undefined, fastWakeMs, 'the watcher has no PostgreSQL backend');
    await publish(first);
    await until(() => seen.length === 1, fastWakeMs, 'delivery did not start');
    pauseListen = true;
    assert.equal((await db.pool.query<{ stopped: boolean }>(
      'SELECT pg_terminate_backend($1, 2000) AS stopped', [oldPid],
    )).rows[0]?.stopped, true);
    await until(() => listeningPaused, recoveryMs, 'the watcher did not attempt to reconnect');
    await publish(second);
    assert.equal(await watchPid(), undefined, 'the second event committed while there was no listener');
    assert.equal(seen.length, 1, 'the second event is still pending');
    resume.resolve();
    await until(async () => {
      const pid = await watchPid();
      return pid !== undefined && pid !== oldPid;
    }, fastWakeMs, 'the watcher did not reconnect');
    await until(() => seen.length >= 2, fastWakeMs, 'the reconnected watcher missed the second event');
    assert.deepEqual(payloads(seen), [first.payload, second.payload]);
  } finally {
    resume.resolve();
  }
});

test('the safety query delivers both events while the head watcher is unavailable', async (t) => {
  const { publish, replica } = await fixture(t);
  const reader = replica();
  const seen = reader.collect(durable('outbox.safety'));
  let observed = false;
  let fail = false;
  let failures = 0;
  const query = reader.pool.query;
  t.mock.method(reader.pool, 'query', (...args: unknown[]) => {
    if (fail && isHeadRead(args[0])) {
      ++failures;
      return Promise.reject(Error('Test head watcher connection unavailable'));
    }
    const result = Reflect.apply(query, reader.pool, args) as Promise<QueryResult>;
    if (!isHeadRead(args[0])) return result;
    return result.then((read) => {
      observed = true;
      return read;
    });
  });
  await reader.start();
  await until(() => observed, fastWakeMs, 'the watcher did not establish its baseline');
  fail = true;
  const first = update();
  const second = update();
  await publish(first);
  await publish(second);
  const committed = performance.now();
  await until(() => failures > 0, fastWakeMs, 'the observer was still available');
  await until(() => seen.length >= 2, recoveryMs, 'the safety query did not recover delivery');
  assert.deepEqual(payloads(seen), [first.payload, second.payload]);
  t.diagnostic(`safety delivery in ${Math.round(performance.now() - committed)} ms`);
});

test('safety polls deliver and shutdown closes a silent LISTEN connection', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const endpoint = new URL(db.pool.options.connectionString!);
  const connections = new Map<number, { incoming: Socket; outgoing: Socket }>();
  const proxy = createServer({ allowHalfOpen: true }, incoming => {
    const port = incoming.remotePort!;
    const outgoing = createConnection({ host: endpoint.hostname, port: Number(endpoint.port) || 5432 });
    connections.set(port, { incoming, outgoing });
    incoming.pipe(outgoing);
    outgoing.pipe(incoming);
    incoming.on('error', () => outgoing.destroy());
    outgoing.on('error', () => incoming.destroy());
    incoming.on('close', () => {
      outgoing.destroy();
      connections.delete(port);
    });
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  try {
    const proxyUrl = new URL(endpoint);
    proxyUrl.hostname = '127.0.0.1';
    proxyUrl.port = String((proxy.address() as AddressInfo).port);
    const reader = replica('outbox_silent_listener', proxyUrl.toString());
    const durableEvents = reader.collect(durable('outbox.silent'));
    const broadcastEvents = reader.collect({ mode: 'broadcast', name: 'outbox.silent.broadcast' });
    const query = Client.prototype.query;
    let listener: ReturnType<typeof connections.get>;
    t.mock.method(Client.prototype, 'query', function (this: Client, ...args: unknown[]) {
      const result = Reflect.apply(query, this, args) as Promise<QueryResult>;
      if (args[0] !== listenSql) return result;
      return result.then(read => {
        const port = (this.connection.stream as Socket).localPort!;
        listener = connections.get(port);
        return read;
      });
    });
    await reader.start();
    await until(() => listener !== undefined, fastWakeMs, 'the watcher did not start');
    await publish(update());
    await until(() => durableEvents.length === 1 && broadcastEvents.length === 1, fastWakeMs, 'healthy delivery did not start');

    // Keep the TCP session up but drop traffic in both directions. The proxy
    // may ACK packets while the application never sees a PostgreSQL response.
    listener!.incoming.unpipe(listener!.outgoing).resume();
    listener!.outgoing.unpipe(listener!.incoming).resume();
    const event = update();
    await publish(event);
    const committed = performance.now();
    await until(() => durableEvents.length === 2 && broadcastEvents.length === 2,
      recoveryMs, 'safety polls did not recover delivery');
    assert.deepEqual(durableEvents[1]?.payload, event.payload);
    assert.deepEqual(broadcastEvents[1]?.payload, event.payload);
    t.diagnostic(`silent listener safety delivery in ${Math.round(performance.now() - committed)} ms`);

    const stopping = performance.now();
    const stopped = await Promise.race([reader.bus.stop().then(() => true), delay(1000, false, { ref: false })]);
    t.diagnostic(`shutdown waited ${Math.round(performance.now() - stopping)} ms`);
    assert.equal(stopped, true, 'shutdown waited for the silent LISTEN peer to close');
  } finally {
    for (const { incoming, outgoing } of connections.values()) {
      incoming.destroy();
      outgoing.destroy();
    }
    await new Promise<void>(resolve => proxy.close(() => resolve()));
  }
});

test('delivery resumes after retention removes the visible head', async (t) => {
  const { db, publish, replica } = await fixture(t);
  const reader = replica();
  const name = 'outbox.pruned';
  const seen = reader.collect(durable(name));
  await reader.start();
  const first = update();
  const second = update();
  await publish(first);
  await until(() => seen.length === 1, fastWakeMs, 'the first event was not delivered');
  await until(async () => (await db.pool.query(
    `SELECT 1 FROM outbox_consumers c JOIN outbox_events e
     ON (e.writer_xid,e.position)=(c.writer_xid,c.position) WHERE c.consumer=$1`, [name],
  )).rowCount === 1, fastWakeMs, 'the first checkpoint was not saved');
  await db.pool.query("UPDATE outbox_events SET created_at=now()-interval '8 days'");
  await pruneOutbox(db.pool, 86400000, 7, 30, 60000);
  assert.equal((await db.pool.query('SELECT 1 FROM outbox_events')).rowCount, 0);
  await delay(200);
  await publish(second);
  await until(() => seen.length >= 2, fastWakeMs, 'the watcher missed the new head after retention');
  assert.deepEqual(payloads(seen), [first.payload, second.payload]);
});

const restartDir = process.env.TEST_OUTBOX_RESTART_DIR;
// This scenario uses an isolated test-db service with no database lease.
// The host restarts the service after "ready", then writes "restarted".
test('a PostgreSQL restart preserves the in-flight delivery and its successor', { skip: !restartDir }, async (t) => {
  const adminUrl = process.env.DATABASE_URL;
  const connect = Pool.prototype.connect;
  t.mock.method(Pool.prototype, 'connect', function (this: Pool, ...args: unknown[]) {
    // The test harness keeps an idle admin connection to drop the cloned database.
    if (this.options.connectionString === adminUrl && this.listenerCount('error') === 0)
      this.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== '57P01') throw error;
      });
    return Reflect.apply(connect, this, args);
  });
  const { db, publish, replica } = await fixture(t);
  const reader = replica();
  const first = update();
  const second = update();
  const seen: DeliveredEvent[] = [];
  const handledAt: number[] = [];
  let running: { event: DeliveredEvent; signal: AbortSignal } | undefined;
  const initialHandler = deferred();
  const startTime = async () => Number((await db.pool.query<{ started: string }>(
    'SELECT extract(epoch FROM pg_postmaster_start_time()) * 1000 AS started',
  )).rows[0]?.started);
  reader.bus.subscribe((event, signal) => {
    if (!running) {
      running = { event, signal };
      return initialHandler.promise;
    }
    seen.push(event);
    handledAt.push(Date.now());
  }, durable('outbox.database_restart'));
  try {
    const before = await startTime();
    await reader.start();
    await publish(first, second);
    await until(() => running !== undefined, fastWakeMs, 'the first handler did not acquire the lock');
    await writeFile(join(restartDir!, 'ready'), '');
    await until(() => running?.signal.aborted === true, 60000, 'the old delivery session survived database shutdown');
    initialHandler.resolve();
    await until(() => access(join(restartDir!, 'restarted')).then(() => true, () => false),
      60000, 'the host did not report a database restart');
    const after = await startTime();
    assert.ok(after > before, 'the PostgreSQL postmaster did not restart');
    await until(() => seen.length >= 2, recoveryMs, 'delivery stalled after the database restarted');
    assert.deepEqual(payloads(seen), [first.payload, second.payload]);
    assert.equal(seen[0]?.id, running?.event.id);
    assert.ok(handledAt[1]! <= after + recoveryMs, 'delivery exceeded the safety deadline after the database restarted');
    t.diagnostic(`both events delivered ${Math.round(handledAt[1]! - after)} ms after PostgreSQL restarted`);
  } finally {
    initialHandler.resolve();
  }
});

test('outbox delivers across two idle replicas with commit-to-handler p95 at most 150 ms', async (t) => {
  const { db, replica } = await fixture(t);
  const readers = [replica(), replica()];
  const name = 'outbox.idle_latency';
  const samples: number[] = [];
  const delivered: string[] = [];
  const expected: string[] = [];
  const sent = new Map<string, number>();
  for (const reader of readers) reader.bus.subscribe((event) => {
    if (event.type !== 'project.updated') return;
    const id = event.payload.projectId;
    delivered.push(id);
    const beforeCommit = sent.get(id);
    if (beforeCommit === undefined) return;
    sent.delete(id);
    samples.push(performance.now() - beforeCommit);
  }, durable(name));
  await Promise.all(readers.map((reader) => reader.start()));
  const writer = await db.pool.connect();
  try {
    for (let index = 0; index < 40; ++index) {
      // Separate commits with idle intervals, spanning different phases of the watcher.
      await delay(100 + (index * 37) % 70);
      const event = update();
      await writer.query('BEGIN');
      await appendEvents(writer, [event]);
      expected.push(event.payload.projectId);
      sent.set(event.payload.projectId, performance.now());
      await writer.query('COMMIT');
      await until(() => samples.length > index, recoveryMs, 'an idle commit was not delivered');
    }
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  samples.sort((a, b) => a - b);
  const p95 = samples[Math.ceil(samples.length * 0.95) - 1]!;
  t.diagnostic(`idle commit-to-handler p95 ${p95.toFixed(1)} ms (${samples.length} commits)`);
  assert.equal(samples.length, 40);
  assert.deepEqual(delivered, expected, 'live delivery across both replicas');
  assert.ok(p95 <= 150, `idle commit-to-handler p95 was ${p95.toFixed(1)} ms`);
});
