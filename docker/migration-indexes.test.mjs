import assert from 'node:assert/strict';
import {test} from 'node:test';
import {migrationViolations, unsafeMigrations} from './migration-indexes.mjs';

test('hot-table migrations reject locking indexes and rewriting defaults',()=>{
  const invalid = [
    'CREATE UNIQUE INDEX issue_number ON public.issues (number);',
    'CREATE /* access path */ UNIQUE INDEX IF NOT EXISTS fresh ON ONLY public."issues" (id);',
    'CREATE INDEX CONCURRENTLY issue_time ON worklog_entries (started_at);',
    'ALTER TABLE "issue_comments" ADD COLUMN "rest_id" bigint GENERATED ALWAYS AS IDENTITY UNIQUE;',
    "ALTER TABLE issues ADD COLUMN digest text, ADD COLUMN rest_id bigint DEFAULT (nextval('sequence'));",
    'ALTER TABLE outbox_events ADD sampled_at timestamptz DEFAULT pg_catalog.clock_timestamp();',
  ];
  for (const sql of invalid) assert.equal(migrationViolations(sql,'2778_unsafe.sql').length,1,sql);
});

test('a concurrent hot-table index is the only statement of a _concurrent.sql migration',()=>{
  const concurrent = 'CREATE INDEX CONCURRENTLY IF NOT EXISTS fresh ON issues (id);\n';
  assert.equal(migrationViolations(concurrent,'2888_views_new.sql').length,1);
  assert.ok(migrationViolations(concurrent+'SELECT 1;','2888_views_new_concurrent.sql').length > 0);
  assert.ok(migrationViolations('CREATE INDEX CONCURRENTLY fresh ON issues (id);','2888_views_new_concurrent.sql').length > 0);
  assert.deepEqual(migrationViolations(concurrent,'2888_views_new_concurrent.sql'),[]);
  assert.equal(migrationViolations('-- Speeds up the page.\n'+concurrent,'2888_views_new_concurrent.sql').length,1);
  assert.equal(migrationViolations('create index concurrently if not exists fresh on issues (id);','2888_views_new_concurrent.sql').length,1);
  assert.deepEqual(migrationViolations(concurrent.replace('CREATE INDEX','CREATE UNIQUE INDEX'),'2888_views_new_concurrent.sql'),[]);
});

test('a concurrent index drop is standalone and idempotent',()=> {
  const name = '3544_security_detect_scan_owner_dispatch_drop_concurrent.sql';
  const sql = 'DROP INDEX CONCURRENTLY IF EXISTS old_index;\n';
  assert.deepEqual(migrationViolations(sql,name),[]);
  assert.equal(migrationViolations(sql+'SELECT 1;',name).length,1);
  assert.equal(migrationViolations(sql.replace('IF EXISTS ',''),name).length,1);
});

test('retired indexes may be dropped concurrently in an idempotent drop-only migration',()=>{
  const file = '3496_queue_retired_concurrent.sql';
  const drop = 'DROP INDEX CONCURRENTLY IF EXISTS queue_turns;';
  assert.deepEqual(migrationViolations(drop+'\n'+drop,file),[]);
  assert.equal(migrationViolations(drop.replace(' IF EXISTS',''),file).length,1);
  assert.equal(migrationViolations(drop.replace(' CONCURRENTLY',''),file).length,1);
  assert.equal(migrationViolations(drop+'\nSELECT 1;',file).length,1);
});

test('online schema changes, stable defaults, and indexing new tables pass migration lint',()=>{
  assert.deepEqual(migrationViolations(
    'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS issue_number ON issues(project_id,number);','2779_issues_number_concurrent.sql'),[]);
  assert.deepEqual(migrationViolations(`
    -- CREATE INDEX fake ON issues(id);
    ALTER TABLE issues ADD COLUMN rest_id bigint;
    ALTER TABLE issues ALTER COLUMN rest_id SET DEFAULT nextval('issue_ids');
    ALTER TABLE issues ADD COLUMN snapshot timestamptz DEFAULT statement_timestamp();
    ALTER TABLE issues ADD COLUMN note text NOT NULL DEFAULT 'clock_timestamp();';
    CREATE TABLE worklog_tombstones (issue_id uuid);
    CREATE INDEX tombstones_issue ON worklog_tombstones(issue_id);
    CREATE INDEX help ON status_names (key);
  `,'2778_metadata.sql'),[]);
});

test('statement triggers on hot tables read only the new transition table',()=>{
  const trigger = references => `CREATE TRIGGER move_entries AFTER UPDATE ON issues
  REFERENCING ${references} FOR EACH STATEMENT EXECUTE FUNCTION move_entries();`;
  assert.equal(migrationViolations(trigger('OLD TABLE AS previous NEW TABLE AS moved'),'2888_views_new.sql').length,1);
  assert.deepEqual(migrationViolations(trigger('NEW TABLE AS moved'),'2888_views_new.sql'),[]);
  assert.deepEqual(migrationViolations(trigger('OLD TABLE AS previous'),'2888_views_new.sql'),[]);
  assert.deepEqual(migrationViolations(trigger('OLD TABLE AS previous NEW TABLE AS moved').replace('ON issues','ON project_stars'),'2888_views_new.sql'),[]);
});

test('paired transition tables require an inspectable equi-full join by id',()=>{
  const migration = join => `
    CREATE FUNCTION compare_rows() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      PERFORM n.id FROM before_rows o ${join} after_rows n USING (id);
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER compare_rows AFTER UPDATE ON mail_delivery
    REFERENCING OLD TABLE AS before_rows NEW TABLE AS after_rows
    FOR EACH STATEMENT EXECUTE FUNCTION compare_rows();
  `;
  const file = '3499_mail_compare_rows.sql';
  assert.deepEqual(migrationViolations(migration('FULL JOIN'),file),[]);
  assert.equal(migrationViolations(migration('JOIN'),file).length,1);
  assert.equal(migrationViolations(migration('FULL JOIN').replace('USING (id);','USING (id); PERFORM id FROM before_rows;'),file).length,1);
});

test('null-rejecting filters on paired transition tables are rejected',()=>{
  const migration = query => `
    CREATE FUNCTION compare_rows() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      ${query};
      RETURN NULL;
    END
    $$;
    CREATE TRIGGER compare_rows AFTER UPDATE ON mail_delivery
    REFERENCING OLD TABLE AS before_rows NEW TABLE AS after_rows
    FOR EACH STATEMENT EXECUTE FUNCTION compare_rows();
  `;
  const join = 'FROM before_rows o FULL JOIN after_rows n USING (id)';
  const file = '3499_mail_compare_rows.sql';
  assert.equal(migrationViolations(migration(`PERFORM n.id ${join}
    WHERE o.state='queued' AND o.lane='transactional' AND n.state='sent' AND n.lane='transactional'`),file).length,1,
    'migration lint must reject a quadratic plan on transition relations');
  const query = materialized => `FOR affected IN
    WITH changed AS ${materialized} (SELECT o.state AS prior,n.state AS next ${join})
    SELECT * FROM changed WHERE prior='queued' AND next='sent' LOOP NULL; END LOOP`;
  assert.equal(migrationViolations(migration(query('')),file).length,1,'an inlined CTE can push down the filters');
  assert.deepEqual(migrationViolations(migration(query('MATERIALIZED')),file),[]);
});

test('DISTINCT FROM comparisons in the select list preserve a safe full join',()=>{
  for (const comparison of ['IS DISTINCT FROM','IS NOT DISTINCT FROM']) {
    const join = `o.state ${comparison} n.state FROM before_rows o FULL JOIN after_rows n USING (id)`;
    for (const query of [`PERFORM ${join};`, `FOR affected IN
      WITH changed AS MATERIALIZED (SELECT ${join})
      SELECT * FROM changed LOOP NULL; END LOOP;`]) {
      const migration = `
        CREATE FUNCTION compare_rows() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          ${query}
          RETURN NULL;
        END
        $$;
        CREATE TRIGGER compare_rows AFTER UPDATE ON mail_delivery
        REFERENCING OLD TABLE AS before_rows NEW TABLE AS after_rows
        FOR EACH STATEMENT EXECUTE FUNCTION compare_rows();`;
      assert.deepEqual(migrationViolations(migration,'3499_mail_compare_rows.sql'),[],query);
    }
  }
});

test('all migration files comply with the online migration rules', async () => {
  assert.deepEqual((await unsafeMigrations()).map(([file]) => file), []);
});
