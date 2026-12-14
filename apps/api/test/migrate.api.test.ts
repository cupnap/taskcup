import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { restoreDatabaseSettings } from '../src/core/database-settings';
import { migrate } from '../src/migrate';
import { createTestServer } from './harness';

const cli = (command: 'migrate' | 'seed', databaseUrl=process.env.DATABASE_URL) =>
  promisify(execFile)('pnpm', ['run', command, ...(command === 'migrate' ? ['--maintenance'] : [])], {
    cwd: join(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      DEMO_ADMIN_PASSWORD: 'test-admin-password',
      DEMO_USER_PASSWORD: 'test-user-password',
    },
    timeout: 15000,
  });

test('upgrading a database refreshes its legacy automation billing comments', async t => {
  const {db, close} = await createTestServer();
  t.after(close);
  await db.pool.query(`
    DELETE FROM taskcup_migrations WHERE name='2828_automation_legacy_billing_comments.sql';
    COMMENT ON COLUMN automation_limits.plan IS 'Previous billing plan';
    COMMENT ON COLUMN automation_limits.allow_overage IS 'Previous billing flag';
    COMMENT ON COLUMN automation_usage.overage_steps IS 'Previous usage counter';
  `);
  await migrate(db.pool);
  const {rows} = await db.pool.query(`
    SELECT col_description(a.attrelid, a.attnum) AS comment
    FROM (VALUES ('automation_limits'::regclass, 'plan'),
                 ('automation_limits'::regclass, 'allow_overage'),
                 ('automation_usage'::regclass, 'overage_steps')) AS fields(relation, column_name)
    JOIN pg_attribute a ON a.attrelid=fields.relation AND a.attname=fields.column_name
  `);
  assert.deepEqual(rows.map(({comment}) => comment),
    Array<string>(3).fill('Legacy billing column retained for rolling upgrades and rollbacks'));
});

test('migrate and seed survive four seconds of SQL with two-second database defaults', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  await db.pool.query(`
    DO $$ BEGIN
      EXECUTE format('ALTER DATABASE %I SET transaction_timeout = %L', current_database(), '2s');
      EXECUTE format('ALTER DATABASE %I SET idle_in_transaction_session_timeout = %L', current_database(), '2s');
    END $$;
    CREATE FUNCTION slow_migration() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.name = '0091_core_database_transaction_timeouts.sql' THEN
        PERFORM pg_sleep(4);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER slow_migration BEFORE INSERT ON taskcup_migrations
      FOR EACH ROW EXECUTE FUNCTION slow_migration();
    DELETE FROM taskcup_migrations WHERE name='0091_core_database_transaction_timeouts.sql';
    CREATE FUNCTION slow_seed() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.email = 'admin@taskcup.test' THEN
        PERFORM pg_sleep(4);
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER slow_seed BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION slow_seed();
  `);
  await cli('seed');
  await cli('migrate');
  assert.equal(
    (
      await db.pool.query(
        "SELECT 1 FROM taskcup_migrations WHERE name='0091_core_database_transaction_timeouts.sql'",
      )
    ).rowCount,
    1,
  );
  assert.deepEqual(
    (
      await db.pool.query(
        "SELECT name FROM users WHERE email='admin@taskcup.test'",
      )
    ).rows,
    [{ name: 'Demo Administrator' }],
  );
});

test('migrate and seed report a terminated PostgreSQL session as a CLI error', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  await db.pool.query(`
    CREATE FUNCTION terminate_script() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM pg_terminate_backend(pg_backend_pid());
      PERFORM pg_sleep(0.1);
      RETURN NEW;
    END $$;
    CREATE TRIGGER terminate_migration BEFORE INSERT ON taskcup_migrations
      FOR EACH ROW EXECUTE FUNCTION terminate_script();
    CREATE TRIGGER terminate_seed BEFORE INSERT ON users
      FOR EACH ROW EXECUTE FUNCTION terminate_script();
    DELETE FROM taskcup_migrations WHERE name='0091_core_database_transaction_timeouts.sql';
  `);
  for (const command of ['migrate', 'seed'] as const) {
    await assert.rejects(cli(command), {
      code: 1,
      stderr: new RegExp('^' + command + ' failed: .*terminat', 'im'),
    });
  }
});

test('persistent migration lock failures log retries and exit with the pending migration named', async t => {
  const {db, close} = await createTestServer();
  t.after(close);
  const migration = '0091_core_database_transaction_timeouts.sql';
  await db.pool.query(`
    CREATE FUNCTION reject_migration_record() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.name = '0091_core_database_transaction_timeouts.sql' THEN
        RAISE lock_not_available USING MESSAGE = 'migration record lock is busy';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER reject_migration_record BEFORE INSERT ON taskcup_migrations
      FOR EACH ROW EXECUTE FUNCTION reject_migration_record();
    DELETE FROM taskcup_migrations WHERE name='0091_core_database_transaction_timeouts.sql';
  `);
  await assert.rejects(cli('migrate'), {
    code: 1,
    stderr: /0091_core_database_transaction_timeouts\.sql.*lock.*retry.*\n[\s\S]*migrate failed: .*0091_core_database_transaction_timeouts\.sql.*after 10 attempts/i,
  });
  assert.equal((await db.pool.query('SELECT FROM taskcup_migrations WHERE name=$1', [migration])).rowCount, 0);
  await db.pool.query('DROP TRIGGER reject_migration_record ON taskcup_migrations');
  await migrate(db.pool, undefined, {maintenance: true});
  assert.equal((await db.pool.query('SELECT FROM taskcup_migrations WHERE name=$1', [migration])).rowCount, 1);
});

test('concurrent migrators resume a partially built index group and replace an invalid index', async (t) => {
  const {db, close} = await createTestServer();
  t.after(close);
  const {pool} = db;
  const migration = '1901_worklog_search_indexes_concurrent.sql';
  const indexes = async () => (await pool.query<{name: string; valid: boolean; oid: number; relation: string}>(
    `SELECT c.relname AS name,i.indisvalid AS valid,c.oid,i.indrelid::regclass::text AS relation
     FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
     WHERE c.relname IN ('worklog_entries_comment_search','worklog_estimates_original_search','worklog_estimates_remaining_search')
     ORDER BY c.relname`,
  )).rows;
  const [first] = await indexes();
  assert.ok(first?.valid);
  await pool.query(`
    CREATE TABLE index_recovery_probe(reference text);
    INSERT INTO index_recovery_probe VALUES ('Накладная № 42'),('Накладная № 42');
    DROP INDEX worklog_estimates_original_search;
    DROP INDEX worklog_estimates_remaining_search;
    DELETE FROM taskcup_migrations WHERE name LIKE '1901_%'
  `);
  // PostgreSQL retains the invalid index after a failed concurrent build.
  await assert.rejects(pool.query(
    'CREATE UNIQUE INDEX CONCURRENTLY worklog_estimates_original_search ON index_recovery_probe(reference)',
  ), {code: '23505'});
  const [, invalid] = await indexes();
  assert.equal(invalid?.valid, false);

  const maintenance = {maintenance: true};
  await Promise.all([migrate(pool, undefined, maintenance), migrate(pool, undefined, maintenance)]);
  const [preserved, ...recovered] = await indexes();
  assert.deepEqual(preserved, first, 'a successful build is reused on retry');
  assert.deepEqual(recovered.map(({name, valid, relation}) => ({name, valid, relation})), [
    {name: 'worklog_estimates_original_search', valid: true, relation: 'worklog_estimates'},
    {name: 'worklog_estimates_remaining_search', valid: true, relation: 'worklog_estimates'},
  ]);
  assert.equal((await pool.query('SELECT FROM taskcup_migrations WHERE name=$1', [migration])).rowCount, 1);
});

test('a schema migration waiting for a reader lets issue writes run before retrying', async t => {
  const url = new URL(process.env.DATABASE_URL!);
  const database = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({connectionString: url.href});
  await admin.query('CREATE DATABASE ' + database);
  url.pathname = '/' + database;
  const pool = new Pool({connectionString: url.href, lock_timeout: 800});
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE ' + database + ' WITH (FORCE)');
    await admin.end();
  });
  await migrate(pool, '2410');
  await pool.query(`
    WITH owner AS (
      INSERT INTO users(name,email) VALUES('Галина Власова','receiver@example.test') RETURNING id
    )
    INSERT INTO projects(key,name,lead_id) SELECT 'STORE','Приёмка на склад',id FROM owner`);
  await pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT p.id,1,t.id,s.id,r.id,'Проверить накладную',p.lead_id
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    CROSS JOIN issue_priorities r WHERE p.key='STORE' AND r.is_default`);
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('LOCK TABLE issues IN ACCESS SHARE MODE');
  const upgraded = migrate(pool, '2411');
  void upgraded.catch(() => undefined);
  try {
    let waiting = false;
    for (let attempt = 0; attempt < 100 && !waiting; attempt++) {
      waiting = Boolean((await pool.query(`
        SELECT FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
          AND query LIKE 'ALTER TABLE issues ADD COLUMN attachment_count%'`)).rowCount);
      if (!waiting) await delay(10);
    }
    assert.ok(waiting, 'the migration has requested the conflicting table lock');
    assert.equal((await pool.query("UPDATE issues SET title='Сверить накладную' WHERE number=1")).rowCount, 1);
  } finally {
    await blocker.query('COMMIT');
    blocker.release();
    await upgraded;
  }
  assert.deepEqual((await pool.query('SELECT title,attachment_count FROM issues')).rows,
    [{title: 'Сверить накладную', attachment_count: null}]);
});

test('migrate restores database settings that a logical restore loses and keeps operator overrides', async (t) => {
  const {db, close} = await createTestServer();
  t.after(close);
  const settings = async () => (await db.pool.query<{setting:string}>(`SELECT unnest(setconfig) AS setting FROM pg_db_role_setting
    WHERE setrole=0 AND setdatabase=(SELECT oid FROM pg_database WHERE datname=current_database()) ORDER BY 1`)).rows.map(row => row.setting);
  const expected = ['idle_in_transaction_session_timeout=60s','jit=off','transaction_timeout=60s'];
  assert.deepEqual(await settings(), expected);
  await db.pool.query("DO $$ BEGIN EXECUTE format('ALTER DATABASE %I RESET ALL', current_database()); END $$");
  assert.deepEqual(await settings(), []);
  await migrate(db.pool);
  assert.deepEqual(await settings(), expected);
  await db.pool.query("DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET transaction_timeout = %L', current_database(), '5min'); END $$");
  await migrate(db.pool);
  assert.deepEqual(await settings(), ['idle_in_transaction_session_timeout=60s','jit=off','transaction_timeout=5min']);
});

test('migrate by a non-owner prints runnable commands for lost database settings and exits successfully', async t => {
  const {db,close} = await createTestServer();
  const role = 'migration_' + randomUUID().replaceAll('-', '');
  const url = new URL(process.env.DATABASE_URL!);
  const {rows:[database]} = await db.pool.query<{name:string}>('SELECT quote_ident(current_database()) AS name');
  await db.pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'migration-test'`);
  t.after(async () => {
    try { await db.pool.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`); }
    finally { await close(); }
  });
  await db.pool.query(`GRANT ALL ON SCHEMA public TO ${role};
    GRANT ALL ON ALL TABLES IN SCHEMA public TO ${role}; GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO ${role}`);
  url.username = role;
  url.password = 'migration-test';
  const run = () => cli('migrate', url.href);
  assert.doesNotMatch((await run()).stderr, /ALTER DATABASE/);
  await db.pool.query(`ALTER DATABASE ${database!.name} RESET ALL`);
  const {stderr} = await run();
  assert.match(stderr, /warning.*database owner/i);
  const commands = stderr.split('\n').filter(line => line.startsWith('ALTER DATABASE '));
  assert.deepEqual(commands.sort(),[
    `ALTER DATABASE ${database!.name} SET idle_in_transaction_session_timeout = '60s';`,
    `ALTER DATABASE ${database!.name} SET jit = 'off';`,
    `ALTER DATABASE ${database!.name} SET transaction_timeout = '60s';`,
  ]);
  await db.pool.query(commands.join('\n'));
  assert.doesNotMatch((await run()).stderr, /ALTER DATABASE/);
});

test('database settings restoration propagates non-permission SQL errors', async t => {
  const {db,close} = await createTestServer();
  t.after(close);
  const client = await db.pool.connect();
  try {
    await client.query("DO $$ BEGIN EXECUTE format('ALTER DATABASE %I RESET jit', current_database()); END $$");
    await client.query('BEGIN READ ONLY');
    await assert.rejects(restoreDatabaseSettings(client,new Set(['0811_core_disable_jit.sql'])),{code:'25006'});
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
