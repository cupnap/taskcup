import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {completeMigrationBackfills} from './backfill-fixture';

const exec = promisify(execFile);

test('choices from before field schemes and version values survive migration to field schemes', async (t) => {
  const original = new URL(process.env.DATABASE_URL!);
  assert.ok(original.pathname.endsWith('_test'));
  const name = 'taskcup_field_upgrade_' + randomUUID().replaceAll('-', '');
  const url = new URL(original);
  url.pathname = '/' + name;
  const admin = new Pool({connectionString: original.href});
  t.after(() => admin.end());
  await admin.query('CREATE DATABASE ' + name);
  const pool = new Pool({connectionString: url.href});
  t.after(async () => {
    await pool.end();
    const cleanup = new Pool({connectionString: original.href});
    try {
      await cleanup.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    } finally {
      await cleanup.end();
    }
  });

  await migrate(pool, '1000');
  await exec(process.execPath, ['--import', 'tsx', resolve(__dirname, '../src/seed.ts')], {env: {
    ...process.env, DATABASE_URL: url.href,
    DEMO_ADMIN_PASSWORD: randomUUID(), DEMO_USER_PASSWORD: randomUUID(),
  }});
  const seed = async () => (await pool.query<{key: string; name: string; members: string[]}>(
    `SELECT p.key,p.name,array_agg(u.email ORDER BY u.email) AS members
     FROM projects p JOIN project_members m ON m.project_id=p.id JOIN users u ON u.id=m.user_id
     GROUP BY p.key,p.name ORDER BY p.key`,
  )).rows;
  const beforeSeed = await seed();
  assert.deepEqual(beforeSeed.map(({key, name, members}) => [key, name, members]), [
    ['MOB', 'Mobile App', ['admin@taskcup.test', 'maria@taskcup.test', 'oleg@taskcup.test', 'vera@taskcup.test']],
    ['OPS', 'Internal Services', ['admin@taskcup.test', 'maria@taskcup.test', 'oleg@taskcup.test', 'vera@taskcup.test']],
  ]);
  const {rows: [issue]} = await pool.query<{id: string; project_id: string; type_id: string; author_id: string}>(
    `INSERT INTO issues(project_id,number,type_id,status_id,author_id,priority_id,title)
     SELECT p.id,1,t.id,s.id,p.lead_id,r.id,'Согласовать маршрут поставки'
     FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
     JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
     JOIN issue_priorities r ON r.is_default WHERE p.key='MOB'
     RETURNING id,project_id,type_id,author_id`,
  );
  assert.ok(issue);
  const choices = [
    {id: randomUUID(), name: 'Северный склад'},
    {id: randomUUID(), name: 'Региональный отдел документов'},
  ];
  const selected = choices.map(({id}) => id).reverse();
  const {rows: [field]} = await pool.query<{id: string}>(
    `INSERT INTO customfield_definitions(owner_project_id,name,kind,type_ids,required,options,default_value)
     VALUES($1,'Маршрут поставки','multiselect',ARRAY[$2::uuid],true,$3,$4) RETURNING id`,
    [issue.project_id, issue.type_id, JSON.stringify(choices), JSON.stringify(selected)],
  );
  assert.ok(field);
  await pool.query(
    'INSERT INTO customfield_values(issue_id,field_id,value,list_value) VALUES($1,$2,$3,$4)',
    [issue.id, field.id, JSON.stringify(selected), selected],
  );
  const history = [{id: field.id, name: 'Маршрут поставки', kind: 'multiselect', value: selected,
    displayValue: ['Региональный отдел документов', 'Северный склад']}];
  await pool.query(
    `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
     VALUES($1,$2,$3,'null',to_jsonb($4::text))`,
    [issue.id, issue.author_id, 'customFields.' + field.id, JSON.stringify(history)],
  );
  const snapshot = async () => (await pool.query(
    `SELECT d.id,d.name,d.kind,d.project_ids,d.type_ids,d.required,d.options,d.default_value,
       v.issue_id,v.value,v.list_value,h.new_value AS history
     FROM customfield_definitions d JOIN customfield_values v ON v.field_id=d.id
     JOIN issue_history h ON h.issue_id=v.issue_id AND h.field='customFields.'||d.id
     WHERE d.id=$1`, [field.id],
  )).rows;
  const before = await snapshot();
  assert.equal(before.length, 1);
  await migrate(pool, '1700');
  assert.deepEqual(await snapshot(), before);
  const {rows: [version]} = await pool.query<{id:string}>(
    "INSERT INTO release_versions(project_id,name,position) VALUES($1,'Пилотная сборка для терминала',1) RETURNING id",
    [issue.project_id],
  );
  assert.ok(version);
  await pool.query(
    `WITH fields AS (
       INSERT INTO customfield_definitions(owner_project_id,name,kind,default_value)
       VALUES($1,'Целевая сборка','version',to_jsonb($3::text)),
             ($1,'Затронутые сборки','versions',jsonb_build_array($3::text))
       RETURNING id,kind,default_value
     )
     INSERT INTO customfield_values(issue_id,field_id,value,text_value,list_value)
     SELECT $2,id,default_value,CASE WHEN kind='version' THEN $3::text END,
       CASE WHEN kind='versions' THEN ARRAY[$3::text] END FROM fields`,
    [issue.project_id, issue.id, version.id],
  );
  const versionValues = async () => (await pool.query(
    `SELECT d.kind,d.default_value,v.value,v.text_value,v.list_value
     FROM customfield_definitions d JOIN customfield_values v ON v.field_id=d.id
     WHERE v.issue_id=$1 AND d.kind IN ('version','versions') ORDER BY d.kind`, [issue.id],
  )).rows;
  const beforeVersions = await versionValues();
  assert.equal(beforeVersions.length, 2);
  await migrate(pool);
  assert.deepEqual(await versionValues(), beforeVersions);
  assert.deepEqual(await seed(), beforeSeed);
  assert.deepEqual(await snapshot(), before);
  assert.equal((await pool.query('SELECT FROM query_issue_substrings WHERE issue_id=$1', [issue.id])).rowCount, 0);
  await completeMigrationBackfills(url, 1000);
  const {rows: [substring]} = await pool.query<{title: string; description: string}>(
    'SELECT title,description FROM query_issue_substrings WHERE issue_id=$1', [issue.id],
  );
  assert.deepEqual(substring, {title:'согласовать маршрут поставки',description:''});
  const {rows: [definition]} = await pool.query<{description: string | null; help: string | null}>(
    `SELECT to_jsonb(d)->>'description' AS description,to_jsonb(d)->>'help_text' AS help
     FROM customfield_definitions d WHERE id=$1`, [field.id],
  );
  assert.deepEqual(definition, {description: '', help: ''});
  const {rows: [effective]} = await pool.query<{visible: boolean}>(
    'SELECT customfield_visible(d,$2,$3) AS visible FROM customfield_definitions d WHERE id=$1',
    [field.id, issue.project_id, issue.type_id],
  );
  assert.equal(effective?.visible, true);
});
