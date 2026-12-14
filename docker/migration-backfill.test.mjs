import assert from 'node:assert/strict';
import test from 'node:test';
import {fingerprint, hotTables, lintMigrationBackfills, migrationBackfillViolations, migrationSeriesViolations, readMigrations, readReleased} from './migration-backfill.mjs';

test('migrations do not rewrite existing rows of issue-sized tables', () => {
  const kinds = sql => migrationBackfillViolations('query/3699_query_new.sql', sql).map(({table}) => table);
  assert.deepEqual(kinds('UPDATE query_document_issue_rows r SET type_id=i.type_id FROM issues i WHERE i.id=r.id;'), ['query_document_issue_rows']);
  assert.deepEqual(kinds('INSERT INTO query_document_issue_rows SELECT id,project_id FROM issues;'), ['query_document_issue_rows']);
  assert.deepEqual(kinds('DELETE FROM ONLY public."issue_history" WHERE field=$1;'), ['issue_history']);
  assert.deepEqual(kinds("-- taskcup:batched\nDO $$ BEGIN LOOP UPDATE issues SET rank=1 WHERE id=ANY(ids); COMMIT; END LOOP; END $$;"), ['issues']);
  assert.deepEqual(kinds(`CREATE FUNCTION sync() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN INSERT INTO query_document_issue_rows(id) VALUES(NEW.id); UPDATE query_document_issue_rows SET id=NEW.id; RETURN NULL; END $$;`), []);
  assert.deepEqual(kinds("INSERT INTO issue_link_types(outward_key) VALUES('blocks');\nUPDATE projects SET archived=false;"), []);
  assert.deepEqual(kinds("-- UPDATE issues SET title='x';\nALTER TABLE issues ADD COLUMN flagged boolean;"), []);
  assert.deepEqual(kinds("INSERT INTO issue_history(issue_id,field) VALUES ('00000000-0000-0000-0000-000000000000','x');"), []);
});

test('the attachment scan queue grows with the attachments and is checked like them', () => {
  const kinds = sql => migrationBackfillViolations('security-detect/3699_security_detect_new.sql', sql).map(({table}) => table);
  assert.deepEqual(kinds("UPDATE security_detect_attachment_scans SET reason='parseError' WHERE reason IS NULL;"), ['security_detect_attachment_scans']);
  assert.deepEqual(kinds('CREATE INDEX security_detect_scan_x ON security_detect_attachment_scans(updated_at);'), ['security_detect_attachment_scans']);
  assert.deepEqual(kinds("ALTER TABLE security_detect_attachment_scans ADD CONSTRAINT scan_reason CHECK (reason<>'');"), ['security_detect_attachment_scans']);
  assert.deepEqual(kinds("ALTER TABLE security_detect_attachment_scans ADD CONSTRAINT scan_reason CHECK (reason<>'') NOT VALID;"), []);
});

test('a hot table the current release creates is still empty for the migrations of that release only', () => {
  const create = 'CREATE TABLE security_detect_attachment_scans (attachment_id uuid PRIMARY KEY, reason text);';
  const validate = 'ALTER TABLE security_detect_attachment_scans VALIDATE CONSTRAINT security_detect_attachment_scans_reason_check;';
  const creator = 'security-detect/3517_security_detect_scan_queue.sql';
  const messages = series => migrationSeriesViolations(series).map(({file, message}) => file + ' ' + message);
  const violation = file => [file + ' VALIDATE CONSTRAINT belongs in a background job'];
  assert.deepEqual(messages([[creator, create, false], ['m/3539_validate.sql', validate, false]]), []);
  assert.deepEqual(messages([[creator, create, true], ['m/3539_validate.sql', validate, false]]), violation('m/3539_validate.sql'));
  assert.deepEqual(messages([[creator, create, false], ['m/3698_later.sql', validate, false]]), violation('m/3698_later.sql'));
  assert.deepEqual(messages([['m/3518_other.sql', create, false], ['m/3539_validate.sql', validate, false]]), violation('m/3539_validate.sql'));
});

test('hot tables of earlier packages are not empty, even while the list of released migrations lags behind master', async () => {
  const probe = `CREATE INDEX worklog_entries_review_probe ON worklog_entries(created_at);
ALTER TABLE issue_components ADD CONSTRAINT issue_components_review_probe CHECK (issue_id IS NOT NULL);
ALTER TABLE release_issue_versions ALTER COLUMN issue_id TYPE text;
CREATE INDEX issues_review_probe ON issues(created_at);`;
  const released = await readReleased();
  const series = (await readMigrations()).map(([file, sql]) => [file, sql, released.has(fingerprint(file, sql))]);
  const file = 'worklog/3698_worklog_later.sql';
  const found = migrationSeriesViolations([...series, [file, probe, false]]);
  assert.deepEqual(found.map(violation => violation.file + ' ' + violation.table),
    ['worklog_entries', 'issue_components', 'release_issue_versions', 'issues'].map(table => file + ' ' + table));
  // The same holds for every hot table the tree creates, whichever module the migration belongs to.
  for (const table of hotTables) {
    const later = [file, `CREATE INDEX later_probe ON ${table}(created_at);`, false];
    assert.equal(migrationSeriesViolations([...series, later]).length, 1, table);
  }
});

const reviewProbes = [
  ['dynamic SQL string', "DO $$ BEGIN EXECUTE 'UPDATE issues SET flagged=false'; END $$;", ['issues']],
  ['dynamic SQL format', "DO $$ BEGIN EXECUTE format('UPDATE %I SET flagged=false', 'issues'); END $$;", ['issues']],
  ['SQL function called by SELECT', `
    CREATE FUNCTION fill() RETURNS void LANGUAGE sql AS $$ UPDATE issues SET votes_count=0 $$;
    SELECT fill() FROM projects;`, ['issues']],
  ['PL/pgSQL function called by PERFORM', `
    CREATE FUNCTION fill() RETURNS void LANGUAGE plpgsql AS $f$ BEGIN UPDATE issues SET votes_count=0; END $f$;
    DO $$ BEGIN PERFORM fill(); END $$;`, ['issues']],
  ['MERGE', 'MERGE INTO issues i USING worklog_estimates e ON e.issue_id=i.id WHEN MATCHED THEN UPDATE SET votes_count=1;', ['issues']],
  ['UPDATE following a CTE', 'WITH x AS (SELECT id FROM projects) UPDATE issues SET flagged=false FROM x WHERE x.id=issues.project_id;', ['issues']],
  ['UPDATE in a CTE', 'WITH moved AS (UPDATE issues SET flagged=false RETURNING id) SELECT count(*) FROM moved;', ['issues']],
  ['INSERT TABLE', 'INSERT INTO query_issue_substrings TABLE staging_substrings;', ['query_issue_substrings']],
  ['stored generated column', 'ALTER TABLE issues ADD COLUMN r bigint GENERATED ALWAYS AS (worklog_spent*100) STORED;', ['issues']],
  ['volatile column default', 'ALTER TABLE issues ADD COLUMN token uuid NOT NULL DEFAULT gen_random_uuid();', ['issues']],
  ['unproved NOT NULL', 'ALTER TABLE issues ALTER COLUMN creator_id SET NOT NULL;', ['issues']],
  ['rewriting column type', 'ALTER TABLE issues ALTER COLUMN votes_count TYPE bigint;', ['issues']],
  ['blocking CREATE INDEX', 'CREATE INDEX issues_x ON issues(votes_count);', ['issues']],
  ['single literal primary key', "UPDATE issues SET flagged=true WHERE id='00000000-0000-0000-0000-000000000001';", []],
  ['small table write', 'UPDATE projects SET archived=false;', []],
  ['TRUNCATE', 'TRUNCATE query_issue_substrings;', ['query_issue_substrings']],
  ['quotes inside an inactive body', `CREATE FUNCTION f() RETURNS text LANGUAGE sql AS $$ SELECT 'it''s' || $q$'$q$ $$;
    UPDATE issues SET flagged=false;`, ['issues']],
  ['apostrophe in function comment', `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN -- don't
    RETURN; END $$;
    UPDATE issues SET flagged=false;`, ['issues']],
  ['escaped quote inside an E string', "SELECT E'\\'';\nUPDATE issues SET flagged=false;", ['issues']],
  ['quoted identifier preserves case', 'UPDATE "Issues" SET flagged=false;', []],
  ['schema-qualified update', 'UPDATE public.issues SET flagged=false;', ['issues']],
  ['large relations added in this release', `
    UPDATE issue_flag_comments SET body_hash=body_hash;
    UPDATE sessions SET previous_login_at=NULL;
    UPDATE policy_guests SET project_id=project_id;`, ['issue_flag_comments','sessions','policy_guests']],
];

for (const [name, sql, expected] of reviewProbes) {
  test('migration review: ' + name, () => {
    assert.deepEqual(migrationBackfillViolations('query/3699_query_new.sql', sql).map(({table}) => table), expected);
  });
}

test('constraint subcommands need their own NOT VALID and preserve brief schema changes', () => {
  const found = (sql, file = 'issues/9990_issues_schema.sql') =>
    migrationBackfillViolations(file, sql).map(({table}) => table);
  assert.deepEqual(found(`ALTER TABLE IF EXISTS ONLY "public"."issues"
    ADD CONSTRAINT issue_reporter FOREIGN KEY (author_id) REFERENCES users NOT VALID,
    ADD CONSTRAINT issue_has_number CHECK (number > 0);`), ['issues']);
  assert.deepEqual(found('ALTER TABLE issues ADD COLUMN account uuid REFERENCES users;'), ['issues']);
  assert.deepEqual(found("ALTER TABLE issues ADD COLUMN choices text[] DEFAULT ARRAY['all',random()::text];"), ['issues']);
  assert.deepEqual(found(`ALTER TABLE issues ADD COLUMN visible boolean NOT NULL DEFAULT true,
    ADD COLUMN tagged_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
    ADD COLUMN sequence_id uuid,
    ADD CONSTRAINT issue_has_number CHECK (number > 0) NOT VALID;
    ALTER TABLE issues ALTER COLUMN sequence_id SET DEFAULT gen_random_uuid();`), []);
  assert.deepEqual(found('ALTER TABLE issues VALIDATE CONSTRAINT issue_has_number;'), ['issues']);
  assert.deepEqual(found('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS issue_slug ON issues(slug);',
    'issues/9990_issues_slug_concurrent.sql'), []);
  assert.deepEqual(found('CREATE INDEX CONCURRENTLY issue_slug ON issues(slug);'), ['issues']);
  assert.deepEqual(found('CREATE TABLE issues (id uuid PRIMARY KEY); CREATE INDEX issue_idx ON issues(id);'), []);
  assert.deepEqual(found('CREATE TABLE IF NOT EXISTS issues (id uuid PRIMARY KEY); CREATE INDEX issue_idx ON issues(id);'), ['issues']);
  assert.deepEqual(found(`ALTER TABLE issues ADD COLUMN slug varchar(40);
    ALTER TABLE issues ALTER COLUMN slug SET DATA TYPE varchar(160);
    ALTER TABLE issues ALTER COLUMN slug TYPE text USING (slug);`), []);
  assert.deepEqual(found(`ALTER TABLE issues ADD COLUMN slug varchar(160);
    ALTER TABLE issues ALTER COLUMN slug TYPE varchar(40);`), ['issues']);
  assert.deepEqual(found(`ALTER TABLE issues
    ADD CONSTRAINT issues_creator_nn CHECK ((creator_id IS NOT NULL)) NOT VALID;
    ALTER TABLE issues VALIDATE CONSTRAINT issues_creator_nn;
    ALTER TABLE issues ALTER COLUMN creator_id SET NOT NULL;`).length, 1);
});

test('migration scanner follows invoked functions and dynamic SQL with correct locations', () => {
  const found = sql => migrationBackfillViolations('issues/9990_issues_schema.sql', sql);
  assert.deepEqual(found(`
    CREATE FUNCTION inner_fill() RETURNS void LANGUAGE sql AS $$ DELETE FROM "issues" $$;
    CREATE FUNCTION outer_fill() RETURNS void LANGUAGE sql AS $$ SELECT inner_fill() $$;
    SELECT outer_fill();`).map(({line,table}) => [line,table]), [[4,'issues']]);
  assert.deepEqual(found(`DO $do$
    BEGIN
      EXECUTE format('UPDATE %1$I.%2$I SET title=%3$L', 'public','issues','Проверка');
    END $do$;`).map(({line,table}) => [line,table]), [[3,'issues']]);
  assert.deepEqual(found(`DO $$ BEGIN
    EXECUTE format('ALTER DATABASE %I SET jit TO %L',current_database(),'off');
    EXECUTE format('SELECT %L AS log_message', current_database());
    EXECUTE 'SELECT ''UPDATE issues'' AS message';
  END $$;`), []);
  assert.deepEqual(found(`DO $$ BEGIN EXECUTE 'UPDATE ' || quote_ident(source.table_name) || ' SET title=''''';
    END $$;`).map(({table}) => table), ['<dynamic relation>']);
  assert.deepEqual(found("DELETE FROM issues WHERE id='ffee'::uuid OR archived_at IS NULL;").map(({table}) => table), ['issues']);
  assert.deepEqual(found("WITH changed AS (UPDATE issues SET flagged=false) UPDATE issues SET flagged=true WHERE id='1';")
    .map(({table}) => table), ['issues']);
  assert.deepEqual(found(`CREATE FUNCTION sync() RETURNS trigger LANGUAGE plpgsql
    AS $$ BEGIN DELETE FROM issues; RETURN NULL; END $$;
    CREATE OR REPLACE TRIGGER sync AFTER UPDATE ON issues FOR EACH ROW EXECUTE FUNCTION sync();`), []);
  assert.deepEqual(found(`CREATE FUNCTION refresh() RETURNS void LANGUAGE sql AS $$ UPDATE issues SET flagged=false $$;
    ALTER FUNCTION refresh() SECURITY DEFINER;
    COMMENT ON FUNCTION refresh() IS 'Позже запускается из приложения';`), []);
  assert.deepEqual(found(`DO $$ BEGIN EXECUTE format('CALL %I()', routine_name); END $$;`)
    .map(({table}) => table), ['<dynamic SQL>']);
  assert.deepEqual(found(`/* a /* ; */ comment */ DELETE FROM ONLY ("issues") WHERE archived_at IS NOT NULL;`)
    .map(({table}) => table), ['issues']);
  assert.deepEqual(found(String.raw`DO $$ BEGIN EXECUTE E'\x55PDATE issues SET flagged=false'; END $$;`)
    .map(({table}) => table), ['issues']);
  assert.deepEqual(found(`CREATE FUNCTION inner_fill() RETURNS void LANGUAGE sql
    BEGIN ATOMIC UPDATE issues SET archived_at = now(); END;
    SELECT inner_fill();`).map(({table}) => table), ['issues']);
});

test('every migration that has not run in production fills existing rows outside the migration', async () => {
  assert.deepEqual((await lintMigrationBackfills(await readReleased())).map(({file, line, message}) => file + ':' + line + ' ' + message), []);
});

const secondReview = [
 // --- case / quoting / schema / comments
 ['upper-case UPDATE', 'UPDATE ISSUES SET FLAGGED=FALSE;', true],
 ['quoted lower ident', 'UPDATE "issues" SET flagged=false;', true],
 ['quoted schema+table', 'UPDATE "public"."issues" SET flagged=false;', true],
 ['comment between words', 'UPDATE /* x */ issues -- y\n SET flagged=false;', true],
 ['comment splitting ALTER TABLE', 'ALTER /*x*/ TABLE issues ADD COLUMN t uuid DEFAULT gen_random_uuid();', true],
 ['U& unicode ident', 'UPDATE U&"\\0069ssues" SET flagged=false;', true],
 ['multi-line ALTER mixed', 'ALTER TABLE issues\n  ADD COLUMN a int,\n  ALTER COLUMN votes_count\n    TYPE bigint;', true],
 ['ALTER multi: safe add + FK no NOT VALID', 'ALTER TABLE issues ADD COLUMN a int, ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES users(id);', true],
 ['ALTER multi: SET NOT NULL second', 'ALTER TABLE issues ADD COLUMN a int, ALTER COLUMN creator_id SET NOT NULL;', true],
 ['ALTER ONLY', 'ALTER TABLE ONLY issues ALTER COLUMN creator_id SET NOT NULL;', true],
 ['ALTER IF EXISTS ONLY quoted', 'ALTER TABLE IF EXISTS ONLY "issues" ALTER COLUMN creator_id SET NOT NULL;', true],
 // --- rewrite forms
 ['serial column', 'ALTER TABLE issues ADD COLUMN seq serial;', true],
 ['bigserial column', 'ALTER TABLE issues ADD COLUMN seq bigserial;', true],
 ['default nextval', "ALTER TABLE issues ADD COLUMN seq bigint DEFAULT nextval('s');", true],
 ['default clock_timestamp', 'ALTER TABLE issues ADD COLUMN t timestamptz DEFAULT clock_timestamp();', true],
 ['default random in parens', 'ALTER TABLE issues ADD COLUMN r float8 DEFAULT (random());', true],
 ['default uppercase GEN_RANDOM_UUID', 'ALTER TABLE issues ADD COLUMN r uuid DEFAULT GEN_RANDOM_UUID();', true],
 ['identity column', 'ALTER TABLE issues ADD COLUMN n bigint GENERATED ALWAYS AS IDENTITY;', true],
 ['SET UNLOGGED', 'ALTER TABLE issues SET UNLOGGED;', true],
 ['SET LOGGED', 'ALTER TABLE issues SET LOGGED;', true],
 ['SET TABLESPACE', 'ALTER TABLE issues SET TABLESPACE fast;', true],
 ['SET ACCESS METHOD', 'ALTER TABLE issues SET ACCESS METHOD heap2;', true],
 ['VACUUM FULL', 'VACUUM FULL issues;', true],
 ['CLUSTER', 'CLUSTER issues USING issues_pkey;', true],
 ['REINDEX TABLE', 'REINDEX TABLE issues;', true],
 ['REINDEX INDEX', 'REINDEX INDEX issues_project_page;', true],
 ['LOCK TABLE', 'LOCK TABLE issues IN ACCESS EXCLUSIVE MODE;', true],
 ['ALTER COLUMN TYPE text->int USING', 'ALTER TABLE issues ALTER COLUMN title TYPE integer USING title::integer;', true],
 ['ALTER TYPE with USING same col (unknown prev type)', 'ALTER TABLE issues ALTER COLUMN votes_count TYPE integer USING votes_count;', true],
 ['ADD PRIMARY KEY', 'ALTER TABLE issues ADD PRIMARY KEY (id);', true],
 ['ADD UNIQUE', 'ALTER TABLE issues ADD CONSTRAINT u UNIQUE (number);', true],
 ['ADD CHECK column constraint', 'ALTER TABLE issues ADD COLUMN x int CHECK (x > 0);', true],
 ['ADD column REFERENCES', 'ALTER TABLE issues ADD COLUMN x uuid REFERENCES users;', true],
 ['CHECK NOT VALID in string', "ALTER TABLE issues ADD CONSTRAINT c CHECK (title <> 'NOT VALID');", true],
 ['ADD COLUMN NOT NULL no default', 'ALTER TABLE issues ADD COLUMN x int NOT NULL;', true],
 // --- indexes
 ['CREATE INDEX IF NOT EXISTS', 'CREATE INDEX IF NOT EXISTS i ON issues(x);', true],
 ['CREATE INDEX unnamed', 'CREATE INDEX ON issues(x);', true],
 ['CREATE INDEX ON ONLY', 'CREATE INDEX i ON ONLY issues(x);', true],
 ['CREATE INDEX USING gin', 'CREATE INDEX i ON issues USING gin(labels);', true],
 ['CREATE INDEX quoted', 'CREATE INDEX "I" ON "public"."issues"(x);', true],
 ['CREATE INDEX upper', 'create Unique Index i on Issues(x);', true],
 ['CIC inside DO block', "DO $$ BEGIN EXECUTE 'CREATE INDEX CONCURRENTLY i ON issues(x)'; END $$;", true],
 ['CIC in _concurrent file', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON issues(x);', false, 'x/9999_x_concurrent.sql'],
 ['ALTER INDEX SET TABLESPACE', 'ALTER INDEX issues_project_page SET TABLESPACE fast;', true],
 // --- writes / control-flow bypasses
 ['CTE with ON CONFLICT DO NOTHING before hot UPDATE', "WITH ins AS (INSERT INTO projects(key) VALUES ('A') ON CONFLICT DO NOTHING RETURNING id) UPDATE issues SET flagged=false;", true],
 ['CTE ON CONFLICT DO UPDATE before hot DELETE', "WITH ins AS (INSERT INTO projects(key) VALUES ('A') ON CONFLICT (key) DO UPDATE SET key='A' RETURNING id) DELETE FROM issue_history;", true],
 ['revoke alias before UPDATE', 'WITH revoke AS (SELECT 1) UPDATE issues SET flagged=false;', true],
 ['quoted grant alias then update', 'WITH "grant" AS (SELECT 1) UPDATE issues SET flagged=false;', true],
 ['DO with nested CTE on conflict', "DO $$ BEGIN WITH a AS (INSERT INTO projects(key) VALUES ('A') ON CONFLICT DO NOTHING) UPDATE issues SET flagged=false; END $$;", true],
 ['INSERT ON CONFLICT DO UPDATE on hot from SELECT', 'INSERT INTO issue_votes(issue_id,user_id) SELECT id,author_id FROM issues ON CONFLICT DO NOTHING;', true],
 ['INSERT hot VALUES with subquery rows', 'INSERT INTO issue_votes(issue_id,user_id) VALUES ((SELECT id FROM issues LIMIT 1),(SELECT id FROM users LIMIT 1));', false],
 ['UPDATE hot WHERE id IN (list) (multiple keys)', "UPDATE issues SET flagged=true WHERE id IN ('a','b');", true],
 ['UPDATE hot with bounded key and OR in subquery', "UPDATE issues SET flagged=true WHERE id='1' AND project_id IN (SELECT id FROM projects WHERE a OR b);", false],
 ['UPDATE hot key=literal::uuid', "UPDATE issues SET flagged=true WHERE id='00000000-0000-0000-0000-000000000001'::uuid;", false],
 ['DELETE cascade from small table', 'DELETE FROM projects;', 'note'],
 ['UPDATE small table firing trigger on hot', 'UPDATE issue_statuses SET category=category;', 'note'],
 ['COPY into hot', "COPY issues FROM '/tmp/x';", true],
 ['SELECT INTO hot? (create)', 'SELECT * INTO issues_copy FROM issues;', 'note'],
 ['CREATE TABLE AS from hot into non-hot', 'CREATE TABLE issues_copy AS SELECT * FROM issues;', 'note'],
 ['function declared + called via trigger-less SELECT in FROM', 'CREATE FUNCTION f() RETURNS SETOF int LANGUAGE sql AS $$ UPDATE issues SET flagged=false RETURNING 1 $$;\nSELECT * FROM f();', true],
 ['procedure CALL', 'CREATE PROCEDURE p() LANGUAGE sql AS $$ UPDATE issues SET flagged=false $$;\nCALL p();', true],
 ['function quoted name call', 'CREATE FUNCTION "Fill"() RETURNS void LANGUAGE sql AS $$ UPDATE issues SET flagged=false $$;\nSELECT "Fill"();', true],
 ['function with SET search_path before AS', "CREATE FUNCTION f() RETURNS void LANGUAGE sql SET search_path=public AS $$ UPDATE issues SET flagged=false $$;\nSELECT f();", true],
 ['function body string with doubled quotes', "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS 'UPDATE issues SET title=''x''';\nSELECT f();", true],
 ['function overloaded schema-qualified call', 'CREATE FUNCTION public.f() RETURNS void LANGUAGE sql AS $$ UPDATE issues SET flagged=false $$;\nSELECT public.f();', true],
 ['function via named arg', 'CREATE FUNCTION f(a int) RETURNS void LANGUAGE sql AS $$ UPDATE issues SET flagged=false $$;\nSELECT f(a => 1);', true],
 ['EXECUTE variable from DECLARE (not constant)', "DO $$ DECLARE s text := 'UPDATE issues SET flagged=false'; BEGIN EXECUTE s; END $$;", true],
 ['EXECUTE USING', "DO $$ BEGIN EXECUTE 'UPDATE issues SET flagged=$1' USING false; END $$;", true],
 ['EXECUTE format %s', "DO $$ BEGIN EXECUTE format('UPDATE %s SET flagged=false','issues'); END $$;", true],
 ['FOR IN EXECUTE', "DO $$ DECLARE r record; BEGIN FOR r IN EXECUTE 'DELETE FROM issue_history RETURNING 1' LOOP END LOOP; END $$;", true],
 ['dblink_exec', "SELECT dblink_exec('dbname=x','UPDATE issues SET flagged=false');", 'note'],
 ['PREPARE+EXECUTE top-level', 'PREPARE p AS UPDATE issues SET flagged=false; EXECUTE p;', true],
 ['TRUNCATE ONLY multiple', 'TRUNCATE ONLY projects, issue_history;', true],
 ['TRUNCATE in second position with CASCADE from small', 'TRUNCATE projects CASCADE;', 'note'],
 ['MERGE with schema', 'MERGE INTO public.issues USING x ON x.id=issues.id WHEN MATCHED THEN DELETE;', true],
 // --- safe forms (false positive check)
 ['safe: add nullable column', 'ALTER TABLE issues ADD COLUMN x int;', false],
 ['safe: add column constant default', "ALTER TABLE issues ADD COLUMN x text NOT NULL DEFAULT 'a';", false],
 ['safe: add column now() default', 'ALTER TABLE issues ADD COLUMN x timestamptz NOT NULL DEFAULT now();', false],
 ['safe: drop column', 'ALTER TABLE issues DROP COLUMN x;', false],
 ['safe: set default volatile', 'ALTER TABLE issues ALTER COLUMN x SET DEFAULT gen_random_uuid();', false],
 ['safe: drop not null', 'ALTER TABLE issues ALTER COLUMN x DROP NOT NULL;', false],
 ['safe: FK NOT VALID', 'ALTER TABLE issues ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES users NOT VALID;', false],
 ['safe: CHECK NOT VALID', 'ALTER TABLE issues ADD CONSTRAINT c CHECK (a > 0) NOT VALID;', false],
 ['safe: varchar widen', 'ALTER TABLE issues ADD COLUMN s varchar(10); ALTER TABLE issues ALTER COLUMN s TYPE varchar(20);', false],
 ['safe: rename column', 'ALTER TABLE issues RENAME COLUMN a TO b;', false],
 ['safe: create trigger', 'CREATE TRIGGER t AFTER UPDATE ON issues FOR EACH ROW EXECUTE FUNCTION f();', false],
 ['safe: comment on column with SQL text', "COMMENT ON COLUMN issues.x IS 'UPDATE issues SET x';", false],
 ['safe: INSERT VALUES into hot', "INSERT INTO issue_history(issue_id,field) VALUES ('00000000-0000-0000-0000-000000000000','x');", false],
 ['safe: new table + index', 'CREATE TABLE t2(id int); CREATE INDEX ON t2(id);', false],
 ['safe: DROP INDEX CONCURRENTLY in _concurrent', 'DROP INDEX CONCURRENTLY IF EXISTS i;', false, 'x/9999_x_concurrent.sql'],
 ['safe: function declared, not called', 'CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ UPDATE issues SET flagged=false $$;', false],
 ['safe: ALTER TABLE ... SET (fillfactor)', 'ALTER TABLE issues SET (autovacuum_vacuum_scale_factor=0.01);', false],
 ['safe: select from hot', 'SELECT count(*) FROM issues;', false],
 ['safe: add column bool default false + ON UPDATE CASCADE fk on small', 'ALTER TABLE projects ADD CONSTRAINT fk FOREIGN KEY (lead_id) REFERENCES users ON UPDATE CASCADE;', false],
 ['safe: ADD COLUMN DEFAULT with cast', "ALTER TABLE issues ADD COLUMN x jsonb NOT NULL DEFAULT '{}'::jsonb;", false],
 ['safe: ADD COLUMN DEFAULT ARRAY[]::text[]', "ALTER TABLE issues ADD COLUMN x text[] NOT NULL DEFAULT ARRAY[]::text[];", false],
 ['safe: ADD COLUMN DEFAULT current_user', "ALTER TABLE issues ADD COLUMN x text DEFAULT current_user;", false],
 ['safe: ADD COLUMN DEFAULT (now() at time zone utc)', "ALTER TABLE issues ADD COLUMN x timestamp DEFAULT (now() AT TIME ZONE 'utc');", false],
 ['safe: ADD COLUMN DEFAULT to_char(now)', "ALTER TABLE issues ADD COLUMN x text DEFAULT to_char(now(),'YYYY');", false],
 ['safe: ADD COLUMN DEFAULT interval', "ALTER TABLE issues ADD COLUMN x interval DEFAULT interval '1 day';", false],
 ['safe: ALTER TYPE varchar->text no using', 'ALTER TABLE issues ADD COLUMN s varchar(10); ALTER TABLE issues ALTER COLUMN s TYPE text;', false],
 ['safe: SET STATISTICS', 'ALTER TABLE issues ALTER COLUMN x SET STATISTICS 1000;', false],
 ['safe: DROP CONSTRAINT', 'ALTER TABLE issues DROP CONSTRAINT c;', false],
];

for (const [name, sql, expected, file] of secondReview) {
  test('migration second review: ' + name, () => {
    // The review marked indirect effects without the supporting schema as observations.
    assert.equal(migrationBackfillViolations(file ?? 'issues/9990_issues_schema.sql', sql).length > 0, expected === true);
  });
}

test('the concurrent migration format must be accepted by the runner', () => {
  const valid = sql => migrationBackfillViolations('issues/9990_issues_index_concurrent.sql', sql).length === 0;
  assert.equal(valid('CREATE INDEX CONCURRENTLY i ON issues(id);'), false);
  assert.equal(valid('CREATE INDEX CONCURRENTLY IF NOT EXISTS "i" ON issues(id);'), false);
  assert.equal(valid('CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON issues(id)'), false);
  assert.equal(valid('CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON issues(id); SELECT 1;'), false);
  assert.equal(valid('CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON issues(id); DROP INDEX CONCURRENTLY IF EXISTS old_index;'), true);
});

test('the outer write after a parameterized upsert in a CTE is checked', () => {
  const sql = `WITH t AS (
    INSERT INTO issue_link_types(outward_key) VALUES('blocks')
    ON CONFLICT (outward_key) DO UPDATE SET outward_key=excluded.outward_key RETURNING id
  ) UPDATE issue_links l SET type_id=t.id FROM t WHERE l.type_id IS NULL;`;
  assert.deepEqual(migrationBackfillViolations('issues/9990_link_types.sql', sql).map(v => v.table), ['issue_links']);
});

test('maintenance commands recognize explicit columns, relation lists and safe exports', () => {
  const found = sql => migrationBackfillViolations('issues/9990_issues_schema.sql',sql).map(v => v.table);
  assert.deepEqual(found("COPY issue_history(issue_id,field) FROM '/tmp/history.csv';"), ['issue_history']);
  assert.deepEqual(found("COPY issue_history(issue_id,field) TO '/tmp/history.csv';"), []);
  assert.deepEqual(found('LOCK TABLE staging,ONLY issue_history IN SHARE MODE;'), ['issue_history']);
  assert.deepEqual(found('CLUSTER;'), ['<database>']);
  assert.deepEqual(found('VACUUM (FULL, VERBOSE) public.issue_history;'), ['issue_history']);
  assert.deepEqual(found('ALTER TABLE issues CLUSTER ON issue_history_pkey;'), []);
});
