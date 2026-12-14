import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {copyFile, mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname, join, resolve} from 'node:path';
import {test} from 'node:test';
import {Pool} from 'pg';
import {settleBackfills} from '../src/core/backfills';
import {isolateBackfillReadiness} from '../src/core/backfill-readiness';
import '../src/generated/features';
import {migrate} from '../src/migrate';
import {createTestServer} from './harness';

const migrations = resolve(__dirname, '../migrations');
const titleIndexes = `SELECT count(*)::int AS count FROM pg_index
  WHERE indrelid='issues'::regclass AND pg_get_indexdef(indexrelid) LIKE '%USING gin (query_title_document)%'`;

async function releasedMigrations() {
  const list = await readFile(resolve(__dirname, '../../../docker/migration-released.txt'), 'utf8');
  const root = await mkdtemp(join(tmpdir(), 'taskcup-released-'));
  for (const file of list.split('\n').filter(line => line && !line.startsWith('#'))) {
    await mkdir(join(root, dirname(file)), {recursive: true});
    await copyFile(join(migrations, file), join(root, file));
  }
  return root;
}

test('an upgrade from the released image with issues applies every migration and keeps one title index', async t => {
  isolateBackfillReadiness();
  const original = new URL(process.env.DATABASE_URL!);
  assert.ok(original.pathname.endsWith('_test'));
  const name = 'taskcup_release_upgrade_' + randomUUID().replaceAll('-', '');
  const url = new URL(original);
  url.pathname = '/' + name;
  const admin = new Pool({connectionString: original.href});
  await admin.query('CREATE DATABASE ' + name);
  const pool = new Pool({connectionString: url.href});
  t.after(async () => {
    await pool.end();
    try {
      await admin.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    } finally {
      await admin.end();
    }
  });
  const released = await releasedMigrations();
  t.after(() => rm(released, {recursive: true, force: true}));

  await migrate(pool, undefined, released);
  await pool.query(`
    WITH lead AS (
      INSERT INTO users(email,name) VALUES ('kladovshchik-' || gen_random_uuid() || '@example.test','Мария Кузнецова') RETURNING id
    ) INSERT INTO projects(key,name,lead_id) SELECT 'SKLAD','Складская логистика',id FROM lead`);
  await pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,n,t.id,s.id,r.id,'Пересчитать паллеты в ряду ' || n,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default CROSS JOIN generate_series(1,40) n
      WHERE p.key='SKLAD'`);
  await pool.query(`UPDATE issue_counters c SET last_number=40 FROM projects p WHERE p.id=c.project_id AND p.key='SKLAD'`);
  await pool.query(`INSERT INTO issue_comments(issue_id,author_id,body)
    SELECT id,author_id,'Остатки сверены, расхождение по ряду ' || number FROM issues`);
  assert.deepEqual((await pool.query('SELECT count(*)::int AS count FROM issue_comments')).rows, [{count: 40}]);
  assert.deepEqual((await pool.query(titleIndexes)).rows, [{count: 1}]);

  await migrate(pool);
  assert.deepEqual((await pool.query(titleIndexes)).rows, [{count: 1}]);
  await settleBackfills(pool);
  assert.deepEqual((await pool.query(titleIndexes)).rows, [{count: 1}]);
  assert.deepEqual((await pool.query(`SELECT count(*)::int AS count FROM query_document_issue_rows d
    JOIN issues i ON i.id=d.id AND i.number=d.number`)).rows, [{count: 40}]);
});

test('a fresh installation keeps one title index', async t => {
  const server = await createTestServer();
  t.after(() => server.close());
  assert.deepEqual((await server.db.pool.query(titleIndexes)).rows, [{count: 1}]);
});
