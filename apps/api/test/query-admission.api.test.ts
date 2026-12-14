import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { QueryExecution } from '../src/modules/query/execution';
import { registerQueryField } from '../src/modules/query/fields';
import { issueFixture, response } from './issues-fixture';

test('six simultaneous dashboard counts all return the visible total', async (t) => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', { title: 'План ночной доставки' }), 201);
  t.after(registerQueryField('slowMetric', { kind: 'number', expression: '(SELECT 1 FROM pg_sleep(0.12))' }));
  const query = '?q=' + encodeURIComponent('slowMetric = 1');
  const counts = await Promise.all(
    Array.from({ length: 6 }, () => f.request(f.viewer, '/query/count' + query)),
  );
  for (const res of counts) assert.deepEqual(await response(res, 200), { count: 1 });
});

test('three users running two searches and autocomplete concurrently all receive complete results', async (t) => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', { title: 'Ночная доставка' }), 201);
  t.after(registerQueryField('slowMetric', { kind: 'number', expression: '(SELECT 1 FROM pg_sleep(0.12))' }));
  const query = '?q=' + encodeURIComponent('slowMetric = 1');
  await Promise.all(
    [f.viewer, f.member, f.admin].flatMap((person) => [
      ...[1, 2].map(async () => {
        const page = await response<{ items: unknown[]; count: number }>(
          await f.request(person, '/query/search' + query),
          200,
        );
        assert.equal(page.items.length, 1);
        assert.equal(page.count, 1);
      }),
      (async () => {
        const options = await response<{ values: string[] }>(
          await f.request(person, '/query/suggestions?field=project'),
          200,
        );
        assert.deepEqual(options.values, ['SHIP']);
      })(),
    ]),
  );
});

test('forty searches queue while an unrelated GET stays under 200 ms and 429 waits for the deadline', async (t) => {
  const previous = process.env.QUERY_WAIT_TIMEOUT_MS;
  process.env.QUERY_WAIT_TIMEOUT_MS = '650';
  t.after(() => {
    if (previous === undefined) delete process.env.QUERY_WAIT_TIMEOUT_MS;
    else process.env.QUERY_WAIT_TIMEOUT_MS = previous;
  });
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', { title: 'План ночной доставки' }), 201);
  t.after(registerQueryField('slowMetric', { kind: 'number', expression: '(SELECT 1 FROM pg_sleep(0.45))' }));
  const url = '/query/search?q=' + encodeURIComponent('slowMetric = 1');
  await response(await f.request(f.member, f.list), 200);
  await f.db.pool.query("UPDATE users SET language='en' WHERE id=$1", [f.viewer.id]);
  const start = performance.now();
  const searches = Promise.all(
    Array.from({ length: 40 }, async () => {
      const res = await f.request(f.viewer, url);
      return { res, ms: performance.now() - start };
    }),
  );
  await delay(100);
  const getStart = performance.now();
  await response(await f.request(f.member, f.list), 200);
  const getMs = performance.now() - getStart;
  const results = await searches;
  const complete = results.filter((r) => r.res.status === 200);
  const busy = results.filter((r) => r.res.status === 429);
  console.log('ordinary GET', getMs.toFixed(1), 'ms, admitted', complete.length, 'busy', busy.length);
  assert.ok(getMs < 200);
  assert.ok(complete.length > 4, 'queued work must resume when slots are released');
  assert.ok(busy.length > 0);
  assert.equal(busy.length + complete.length, 40);
  for (const { res, ms } of busy) {
    assert.ok(ms >= 650, '429 before admission deadline at ' + ms);
    assert.ok(Number(res.headers.get('retry-after')) >= 1);
    assert.match(((await res.json()) as { error: { message: string } }).error.message, /too many/i);
  }
  await response(await f.request(f.viewer, '/query/search'), 200);
});

test('twenty searches closed by the client free every TQL slot within 200 ms', async (t) => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', { title: 'Отчёт по возвратам' }), 201);
  t.after(registerQueryField('slowMetric', { kind: 'number', expression: '(SELECT 1 FROM pg_sleep(1.5))' }));
  const url = '/query/count?q=' + encodeURIComponent('slowMetric = 1');
  const busyStatements = async (sleeping = false) =>
    (
      await f.db.pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_stat_activity
         WHERE datname=current_database() AND application_name='taskcup-tql' AND state<>'idle'
           AND (NOT $1::boolean OR (state='active' AND wait_event='PgSleep'))`,
        [sleeping],
      )
    ).rows[0]!.n;
  const abort = new AbortController();
  const closed = Array.from({ length: 20 }, () =>
    fetch(f.base + url, {
      headers: { cookie: f.viewer.cookie, origin: 'http://taskcup.test' },
      signal: abort.signal,
    }).catch(() => undefined),
  );
  try {
    const deadline = performance.now() + 5000;
    let active = await busyStatements(true);
    while (!active && performance.now() < deadline) {
      await delay(10);
      active = await busyStatements(true);
    }
    assert.ok(active > 0, 'searches must be running before the client leaves');
  } finally {
    abort.abort();
  }
  const abortedAt = performance.now();
  await Promise.all(closed);
  let remaining = await busyStatements();
  while (remaining && performance.now() - abortedAt < 200) {
    await delay(10);
    remaining = await busyStatements();
  }
  const freedMs = performance.now() - abortedAt;
  assert.equal(remaining, 0, 'cancelled statements still running after ' + freedMs.toFixed(0) + ' ms');
  const next = performance.now();
  assert.deepEqual(await response(await f.request(f.viewer, '/query/count'), 200), { count: 1 });
  const nextMs = performance.now() - next;
  const freeAt = performance.now() - abortedAt;
  console.log('statements cancelled in', freedMs.toFixed(0), 'ms; next search', nextMs.toFixed(0), 'ms');
  assert.ok(freeAt <= 200, 'queued closed searches delayed the next one to ' + freeAt.toFixed(0) + ' ms');
});

test('replica capacity one admits queued users round-robin and preserves each user’s FIFO order', async (t) => {
  const previous = process.env.QUERY_POOL_SIZE;
  process.env.QUERY_POOL_SIZE = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.QUERY_POOL_SIZE;
    else process.env.QUERY_POOL_SIZE = previous;
  });
  const f = await issueFixture(t);
  const execution = f.app.get(QueryExecution);
  const starts: string[] = [];
  const request = (user: typeof f.viewer, name: string) =>
    execution.run({ ...user, sysadmin: false, sessionId: '' }, async (client) => {
      starts.push(name);
      await client.query('SELECT pg_sleep(0.025)');
    });
  const results = await Promise.allSettled([
    request(f.admin, 'active'),
    request(f.viewer, 'A1'),
    request(f.viewer, 'A2'),
    request(f.member, 'B1'),
    request(f.member, 'B2'),
    request(f.admin, 'C1'),
  ]);
  assert.deepEqual(starts, ['active', 'A1', 'B1', 'C1', 'A2', 'B2']);
  assert.ok(results.every((result) => result.status === 'fulfilled'));
});

test('four user slots occupied on other replicas postpone admission until one is released', async (t) => {
  const f = await issueFixture(t);
  const lock = await f.db.pool.connect();
  try {
    await lock.query('BEGIN');
    for (let n = 1; n <= 4; n++)
      await lock.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('taskcup:tql:'||$1::text||':'||$2::text,0))",
        [n, f.viewer.id],
      );
    let finished = false;
    const result = f.request(f.viewer, '/query/count').then((res) => {
      finished = true;
      return res;
    });
    await delay(120);
    const premature = finished;
    await lock.query('COMMIT');
    assert.deepEqual(await response(await result, 200), { count: 0 });
    assert.equal(premature, false);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
});

test('TQL execution disables PostgreSQL JIT even for inexpensive plans', async (t) => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', { title: 'Проверка бюджета' }), 201);
  t.after(registerQueryField('jitSetting', { kind: 'string', expression: "current_setting('jit')" }));
  const rows = await response<{ count: number }>(
    await f.request(f.viewer, '/query/search?q=' + encodeURIComponent('jitSetting = off')),
    200,
  );
  assert.equal(rows.count, 1);
});

test('count-only requests use visible issues and the shared admission limit', async (t) => {
  const f = await issueFixture(t);
  await response(await f.request(f.admin, f.list, 'POST', { title: 'Сводка смены' }), 201);
  await response(await f.request(f.viewer, '/query/count?q=' + encodeURIComponent('status IN ()')), 400);
  assert.deepEqual(await response(await f.request(f.viewer, '/query/count'), 200), { count: 1 });
  assert.deepEqual(await response(await f.request(f.outsider, '/query/count'), 200), { count: 0 });
});
