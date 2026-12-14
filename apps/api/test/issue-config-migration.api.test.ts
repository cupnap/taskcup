import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

const root = join(__dirname, '../migrations');
const readSnapshot = (db: Pool) => db.query(`
  SELECT p.key,i.id,i.number,i.title,i.parent_id,i.type_id,i.status_id,i.priority_id,i.workflow_resolution,
    t.name AS type, r.name AS priority,
    jsonb_set(j.live,'{statuses}',(
      SELECT coalesce(jsonb_agg(status - 'translations' ORDER BY position),'[]')
      FROM jsonb_array_elements(j.live->'statuses') WITH ORDINALITY AS statuses(status,position)
    )) AS live,(SELECT array_agg(h.field ORDER BY h.field)
      FROM issue_history h WHERE h.issue_id=i.id) AS history
  FROM issues i JOIN projects p ON p.id=i.project_id JOIN issue_types t ON t.id=i.type_id
  JOIN issue_priorities r ON r.id=i.priority_id JOIN workflow_schemes j ON j.project_id=i.project_id
  ORDER BY p.key,i.number`).then(result => result.rows);

test('1500–1549 upgrade keeps real demo project and issue IDs, hierarchy, resolutions, history and links', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const db = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await db.query('CREATE TABLE taskcup_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
    const files = (await Promise.all((await readdir(root)).map(async dir =>
      (await readdir(join(root, dir))).map(file => ({file, path: join(root, dir, file)}))))).flat();
    for (const {file, path} of files.filter(entry => entry.file < '1500').sort((a,b) => a.file.localeCompare(b.file))) {
      await db.query(await readFile(path, 'utf8'));
      await db.query('INSERT INTO taskcup_migrations(name) VALUES($1)', [file]);
    }
    const seed = () => promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname,'..'), timeout: 15_000,
      env: {...process.env, DATABASE_URL: url.toString(), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    await seed();
    const {rows: [principal]} = await db.query(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,workflow_resolution,resolved_at)
      SELECT p.id,1,t.id,s.id,r.id,'Доставить реквизиты в новый кабинет',p.lead_id,'duplicate',clock_timestamp()
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.category='done'
      CROSS JOIN issue_priorities r WHERE p.key='MOB' AND r.is_default RETURNING id,project_id,author_id`);
    const {rows: [subtask]} = await db.query(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,parent_id)
      SELECT p.id,2,t.id,s.id,r.id,'Проверить реквизиты склада в кириллице',p.lead_id,$1
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.subtask
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      CROSS JOIN issue_priorities r WHERE p.key='MOB' AND r.is_default RETURNING id`, [principal.id]);
    const link = (await db.query("INSERT INTO issue_links(source_id,target_id,kind) VALUES($1,$2,'blocks') RETURNING id,kind",
      [principal.id, subtask.id])).rows[0];
    await db.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES($1,$2,'resolution','null','"duplicate"')`, [principal.id, principal.author_id]);

    const snapshot = await readSnapshot(db);
    assert.equal(snapshot.length, 2);
    await migrate(db);
    await seed();
    assert.deepEqual(await readSnapshot(db), snapshot);
    assert.ok((await db.query("SELECT FROM issue_statuses WHERE translations ? 'de' LIMIT 1")).rowCount);
    assert.deepEqual((await db.query('SELECT id,kind FROM issue_links')).rows, [link]);
    assert.deepEqual((await db.query(`
      SELECT p.key,count(t.id)::int AS types
      FROM projects p JOIN issue_config_projects a ON a.project_id=p.id
      JOIN issue_types t ON t.project_id=p.id AND t.available
      GROUP BY p.key ORDER BY p.key`)).rows, [{key: 'MOB', types: 5}, {key: 'OPS', types: 5}]);
    const {rows: [resolution]} = await db.query(
      'SELECT r.legacy_key AS key,r.name FROM issues i JOIN issue_resolutions r ON r.id=i.resolution_id WHERE i.id=$1',
      [principal.id],
    );
    assert.deepEqual(resolution, {key: 'duplicate', name: 'Дубликат'});
  } finally {
    await db.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
