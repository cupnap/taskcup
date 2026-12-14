import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {backfillReady, registerBackfill} from '../src/core';
import {Backfills, settleBackfills} from '../src/core/backfills';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import {createAppWithPausedBackfills} from './backfill-fixture';
import {createTestServer} from './harness';
import {issueFixture} from './issues-fixture';

registerBackfill({
  name: 'test.copy_totals',
  touches: ['backfill_probe_totals'],
  portion: 3,
  async fill(client, after, size) {
    const {rows: [result]} = await client.query<{last: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT id,amount FROM backfill_probe_source WHERE id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         ORDER BY id LIMIT $2 FOR SHARE
       ), copied AS (
         INSERT INTO backfill_probe_totals(id,amount) SELECT id,amount FROM batch
         ON CONFLICT (id) DO UPDATE SET amount=excluded.amount RETURNING id
       )
       SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last,(SELECT count(*) FROM copied)::int AS count`,
      [after, size],
    );
    return {lastId: result!.last, count: result!.count};
  },
});

const fillSource = 'test.z_source';
const cleanSource = 'test.a_cleanup';
const finish = () => Promise.resolve({lastId: null, count: 0});
registerBackfill({name: fillSource, touches: [], fill: finish});
registerBackfill({name: cleanSource, requires: fillSource, touches: [], fill: finish});

test('a background backfill fills existing rows in portions, resumes from its cursor and then reports ready', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  const {pool} = server.db;
  const worker = server.app.get(Backfills);
  // Stop the application loop, so the test drives every portion itself.
  await worker.onModuleDestroy();
  await pool.query('CREATE TABLE backfill_probe_source(id uuid PRIMARY KEY, amount integer NOT NULL)');
  await pool.query('CREATE TABLE backfill_probe_totals(id uuid PRIMARY KEY, amount integer NOT NULL)');
  await pool.query(`INSERT INTO backfill_probe_source
    SELECT ('00000000-0000-0000-0000-' || lpad(n::text,12,'0'))::uuid,n FROM generate_series(1,8) n`);
  await pool.query("INSERT INTO core_backfills(name) VALUES('test.copy_totals')");
  const progress = async () => (await pool.query<{last_id: string | null; completed: boolean}>(
    "SELECT last_id,completed_at IS NOT NULL AS completed FROM core_backfills WHERE name='test.copy_totals'",
  )).rows[0]!;
  const copied = async () => (await pool.query<{count: number}>('SELECT count(*)::int AS count FROM backfill_probe_totals')).rows[0]!.count;

  assert.equal(await worker.step(), true);
  assert.equal(backfillReady('test.copy_totals'), false);
  assert.ok((await progress()).last_id);

  // A row written by the application after the schema change is overwritten with the current source value.
  await pool.query("UPDATE backfill_probe_source SET amount=80 WHERE id='00000000-0000-0000-0000-000000000008'");
  while (!(await progress()).completed) await worker.step();
  assert.equal(await copied(), 8);
  assert.equal((await pool.query<{amount: number}>(
    "SELECT amount FROM backfill_probe_totals WHERE id='00000000-0000-0000-0000-000000000008'")).rows[0]!.amount, 80);
  await server.db.transaction(async ({client}) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query('SELECT 1');
    await worker.step();
    assert.equal(backfillReady('test.copy_totals'), false, 'an open transaction keeps its read path');
  });
  assert.equal(backfillReady('test.copy_totals'), true);
  for (let step = 0; step < 50; step++) {
    if (!await worker.step()) return;
  }
  assert.fail('background jobs did not finish');
});

test('a subsequent database starts with independent backfill readiness', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  assert.equal(backfillReady('test.copy_totals'), false);
});

test('explicit prerequisites take precedence over the alphabetical job order', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  const worker = server.app.get(Backfills);
  await worker.onModuleDestroy();
  await server.db.pool.query('INSERT INTO core_backfills(name) VALUES($1),($2)', [cleanSource, fillSource]);
  assert.equal(await worker.step(), true);
  const finished = async () => (await server.db.pool.query<{name: string}>(
    'SELECT name FROM core_backfills WHERE name=ANY($1::text[]) AND completed_at IS NOT NULL ORDER BY name',
    [[cleanSource, fillSource]],
  )).rows.map(({name}) => name);
  assert.deepEqual(await finished(), [fillSource]);
  assert.equal(await worker.step(), true);
  assert.deepEqual(await finished(), [cleanSource, fillSource]);
});

test('missing constraint targets are logged and leave the next schema job runnable', async t => {
  const server = await createTestServer(createAppWithPausedBackfills);
  t.after(() => server.close());
  const {pool} = server.db;
  await pool.query(`
    CREATE TABLE backfill_target(id integer PRIMARY KEY, derived integer);
    ALTER TABLE backfill_target ADD CONSTRAINT existing_check CHECK (derived >= 0) NOT VALID;
    CREATE TABLE removed_backfill_target(id integer);
    INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column) VALUES
      ('schema.000_missing_constraint','backfill_target','removed_check',NULL),
      ('schema.001_missing_table','removed_backfill_target','removed_check',NULL),
      ('schema.002_missing_column','backfill_target','removed_column_check','removed_column'),
      ('schema.003_existing_constraint','backfill_target','existing_check',NULL);
    DROP TABLE removed_backfill_target;
  `);
  const worker = server.app.get(Backfills);
  for (let stage = 0; stage < 4; stage++) assert.equal(await worker.step(), true);
  const {rows: [result]} = await pool.query<{completed: number; validated: boolean}>(`
    SELECT (SELECT count(*)::int FROM core_backfills WHERE name ~ '^schema.00[0-3]_' AND completed_at IS NOT NULL) AS completed,
      (SELECT convalidated FROM pg_constraint WHERE conrelid='backfill_target'::regclass
       AND conname='existing_check') AS validated`);
  assert.deepEqual(result, {completed: 4, validated: true});
  const logged = server.app.get(DiagnosticTelemetry).recentLogs()
    .filter(({event}) => event === 'schema_backfill_skipped')
    .map(({level,component,job,reason}) => ({level,component,job,reason}));
  assert.deepEqual(logged, ['schema.000_missing_constraint','schema.001_missing_table','schema.002_missing_column']
    .map(job => ({level:'warn',component:'database',job,reason:'missing'})));
});

test('an upgrade without the legacy sprint foreign key does not enqueue its validation', async t => {
  const server = await createTestServer(createAppWithPausedBackfills, undefined, '2551', async pool => {
    await pool.query('ALTER TABLE issues DROP CONSTRAINT issues_project_id_board_sprint_id_fkey');
  });
  t.after(() => server.close());
  assert.equal((await server.db.pool.query(
    "SELECT FROM core_backfills WHERE name='schema.issues.sprint_fk'",
  )).rowCount, 0);
});

test('a constraint finalizer finishes all stages while six transactions continuously write', async t => {
  const server = await createTestServer(createAppWithPausedBackfills);
  t.after(() => server.close());
  const {pool} = server.db;
  await pool.query(`
    CREATE TABLE busy_backfill_target(id integer PRIMARY KEY, derived integer);
    INSERT INTO busy_backfill_target SELECT id,id FROM generate_series(1,6) AS rows(id);
    INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column)
    VALUES('schema.000_busy','busy_backfill_target','busy_target_check','derived');
  `);
  const writers = await Promise.all(Array.from({length: 6}, () => pool.connect()));
  let stopping = false;
  const writes = writers.map(async (writer, index) => {
    try {
      await delay(index * 4);
      let updates = 0;
      while (!stopping) {
        await writer.query('BEGIN');
        await writer.query('UPDATE busy_backfill_target SET derived=derived+1 WHERE id=$1', [index + 1]);
        updates++;
        await delay(110);
        await writer.query('COMMIT');
      }
      return updates;
    } finally {
      await writer.query('ROLLBACK');
      writer.release();
    }
  });
  const written = Promise.all(writes);
  void written.catch(() => undefined);
  try {
    const deadline = performance.now() + 5_000;
    // Let all six sessions take the write lock before the first schema stage.
    let active = 0;
    while (active < 6 && performance.now() < deadline) {
      const {rows: [locks]} = await pool.query<{count: number}>(`
        SELECT count(*)::int AS count FROM pg_locks WHERE relation='busy_backfill_target'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND mode='RowExclusiveLock' AND granted`);
      active = locks!.count;
      if (active < 6) await delay(3);
    }
    assert.equal(active, 6);
    const worker = server.app.get(Backfills);
    const completionDeadline = performance.now() + 5_000;
    let completed = false;
    while (!completed && performance.now() < completionDeadline) {
      await worker.step();
      const {rows: [state]} = await pool.query<{done: boolean}>(`
        SELECT completed_at IS NOT NULL AS done FROM core_backfills WHERE name='schema.000_busy'`);
      completed = state?.done === true;
      if (!completed) await delay(20);
    }
    assert.equal(completed, true);
    await assert.rejects(pool.query('INSERT INTO busy_backfill_target(id) VALUES(7)'), {code: '23502'});
  } finally {
    stopping = true;
    await written;
  }
  assert.ok((await written).every(updates => updates >= 2), 'all six sessions kept writing during schema work');
});

test('a slow issue portion frees its locks within the write budget and retries a smaller portion', async t => {
  const fixture = await issueFixture(t, createAppWithPausedBackfills);
  const {pool} = fixture.db;
  const {rows: [issue]} = await pool.query<{id: string}>(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT p.id,1,ty.id,s.id,r.id,'Проверить накладную',p.lead_id
    FROM projects p JOIN issue_types ty ON ty.project_id=p.id AND ty.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    CROSS JOIN issue_priorities r WHERE p.id=$1 AND r.is_default
    RETURNING id`, [fixture.main.id]);
  const name = 'test.capped_issue_portion';
  let acquired: () => void = () => undefined;
  const acquiredIssue = new Promise<void>(resolve => { acquired = resolve; });
  registerBackfill({
    name,
    touches: ['issues'],
    portion: 4,
    async fill(client, _after, size) {
      await client.query('SELECT FROM issues WHERE id=$1 FOR NO KEY UPDATE', [issue!.id]);
      acquired();
      if (size === 4) await client.query('SELECT pg_sleep(1)');
      return {lastId: issue!.id, count: 1};
    },
  });
  await pool.query('INSERT INTO core_backfills(name) VALUES($1)', [name]);
  const worker = fixture.app.get(Backfills);
  const portion = worker.step();
  void portion.catch(() => undefined);
  const writer = await pool.connect();
  try {
    await Promise.race([acquiredIssue, portion]);
    await writer.query('BEGIN');
    await writer.query("SET LOCAL lock_timeout='650ms'");
    assert.equal((await writer.query("UPDATE issues SET title='Накладная сверена' WHERE id=$1", [issue!.id])).rowCount, 1);
    await writer.query('COMMIT');
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    await portion;
  }
  assert.equal((await pool.query<{last_id: string | null}>(
    'SELECT last_id FROM core_backfills WHERE name=$1', [name],
  )).rows[0]?.last_id, null);
  assert.equal(await worker.step(), true);
  assert.equal((await pool.query(
    'SELECT FROM core_backfills WHERE name=$1 AND last_id=$2 AND completed_at IS NOT NULL', [name, issue!.id],
  )).rowCount, 1);
});

test('constraint validation allows writers and the final NOT NULL stage retries after a busy lock', async t => {
  const server = await createTestServer(createAppWithPausedBackfills);
  t.after(() => server.close());
  const {pool} = server.db;
  await pool.query(`
    CREATE TABLE backfill_constraint_probe(id integer PRIMARY KEY, derived integer);
    INSERT INTO backfill_constraint_probe VALUES(1,100),(2,200);
    INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column)
    VALUES('schema.000_probe','backfill_constraint_probe','derived_during_backfill','derived');
  `);
  const worker = server.app.get(Backfills);
  const validated = async () => (await pool.query<{convalidated: boolean}>(
    "SELECT convalidated FROM pg_constraint WHERE conrelid='backfill_constraint_probe'::regclass AND conname='derived_during_backfill'",
  )).rows[0]?.convalidated;
  assert.equal(await worker.step(), true);
  assert.equal(await validated(), false);
  const writer = await pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('INSERT INTO backfill_constraint_probe VALUES(3,300)');
    assert.equal(await worker.step(), true);
    assert.equal(await validated(), true);
    assert.equal(await worker.step(), true);
    assert.equal(await validated(), true);
    const {rows: [retry]} = await pool.query<{attempts: number; scheduled: boolean}>(`
      SELECT schema_failures AS attempts,schema_retry_at>updated_at AS scheduled
      FROM core_backfills WHERE name='schema.000_probe'`);
    assert.deepEqual(retry, {attempts: 1, scheduled: true});
    assert.ok(server.app.get(DiagnosticTelemetry).recentLogs().some(log =>
      log.event === 'schema_backfill_retry' && log.job === 'schema.000_probe' && log.sqlState === '55P03'));
    await writer.query('COMMIT');
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  await settleBackfills(pool);
  assert.equal(await validated(), undefined);
  await assert.rejects(pool.query('INSERT INTO backfill_constraint_probe(id) VALUES(4)'), {code: '23502'});
  assert.deepEqual((await pool.query('TABLE backfill_constraint_probe ORDER BY id')).rows,
    [{id: 1, derived: 100}, {id: 2, derived: 200}, {id: 3, derived: 300}]);
});
