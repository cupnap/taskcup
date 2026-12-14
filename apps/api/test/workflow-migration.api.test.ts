import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readdir, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {test} from 'node:test';
import {Pool} from 'pg';

test('t1 issues keep their status and acquire the default workflow on upgrade', async () => {
  const url = process.env.DATABASE_URL!;
  assert.ok(new URL(url).pathname.endsWith('_test'));
  const pool = new Pool({connectionString: url});
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const namespace = 'legacy_' + randomUUID().replaceAll('-', '');
    await client.query('CREATE SCHEMA ' + namespace);
    await client.query('SET LOCAL search_path TO ' + namespace);
    const root = join(__dirname, '../migrations');
    const files = (
      await Promise.all(
        (await readdir(root)).map(async (dir) =>
          (await readdir(join(root, dir))).map((file) => ({file, path: join(root, dir, file)})),
        ),
      )
    )
      .flat()
      .sort((a, b) => a.file.localeCompare(b.file));
    for (const item of files.filter(({file}) => file < '0200'))
      await client.query(await readFile(item.path, 'utf8'));
    const {
      rows: [owner],
    } = await client.query(
      "INSERT INTO users(name,email) VALUES('Виктор','legacy@example.test') RETURNING id",
    );
    const {
      rows: [project],
    } = await client.query("INSERT INTO projects(name,key,lead_id) VALUES('Архив','ARC',$1) RETURNING id", [
      owner.id,
    ]);
    const {
      rows: [legacy],
    } = await client.query(
      `
      INSERT INTO issues(project_id,number,type_id,status_id,author_id,priority_id,title)
      SELECT $1,1,t.id,s.id,$2,p.id,'Согласовать старый договор' FROM issue_types t,issue_statuses s,issue_priorities p
      WHERE t.is_default AND s.category='in_progress' AND p.is_default RETURNING id,status_id`,
      [project.id, owner.id],
    );
    for (const item of files.filter(({file}) => file >= '0200' && file < '0211'))
      await client.query(await readFile(item.path, 'utf8'));
    const {
      rows: [field],
    } = await client.query(`INSERT INTO customfield_definitions(name,kind,options,default_value)
      VALUES ('Маршрут','multiselect',ARRAY['Север','Юг'],'["Юг","Север"]') RETURNING id`);
    await client.query(`INSERT INTO customfield_values(field_id,issue_id,value,list_value)
      VALUES ($1,$2,'["Юг","Север"]',ARRAY['Юг','Север'])`, [field.id, legacy.id]);
    const snapshot = JSON.stringify([{id: field.id, name: 'Маршрут', value: ['Юг','Север']}]);
    const before = JSON.stringify([{id: field.id, name: 'Маршрут', value: ['Закрытый склад']}]);
    await client.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
      VALUES ($1,$2,'customFields',to_jsonb($4::text),to_jsonb($3::text))`, [legacy.id, owner.id, snapshot, before]);
    for (const item of files.filter(({file}) => file >= '0211' && file < '0300'))
      await client.query(await readFile(item.path, 'utf8'));
    const migrated = (await client.query(`SELECT d.options,d.default_value,v.value,v.list_value
      FROM customfield_definitions d JOIN customfield_values v ON v.field_id=d.id WHERE d.id=$1`, [field.id])).rows[0];
    assert.deepEqual(migrated.options.map((o: {name: string}) => o.name), ['Север','Юг']);
    const ids = migrated.options.map((o: {id: string}) => o.id).reverse();
    assert.deepEqual(migrated.default_value, ids);
    assert.deepEqual(migrated.value, ids);
    assert.deepEqual(migrated.list_value, ids);
    const history = (await client.query("SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='customFields'", [legacy.id])).rows[0];
    assert.deepEqual(JSON.parse(history.new_value)[0].value, ids);
    const removedChoice = JSON.parse(history.old_value)[0];
    assert.match(removedChoice.value[0], /^[0-9a-f-]{36}$/);
    assert.deepEqual(removedChoice.displayValue, ['Закрытый склад']);
    const index = (await client.query("SELECT pg_get_indexdef('customfield_list'::regclass) AS sql")).rows[0];
    assert.match(index.sql, /USING gin \(field_id, list_value\)/i);
    assert.ok(
      (await client.query("SELECT to_regclass('workflow_schemes') AS registry")).rows[0].registry,
      'legacy projects must acquire a workflow scheme',
    );
    const {
      rows: [scheme],
    } = await client.query('SELECT live FROM workflow_schemes WHERE project_id=$1', [project.id]);
    assert.equal(scheme.live.workflows.length, 1);
    assert.equal(scheme.live.workflows[0].transitions.length, 3);
    assert.ok(scheme.live.statuses.some((s: {id: string}) => s.id === legacy.status_id));
    assert.equal(
      (await client.query('SELECT status_id FROM issues WHERE id=$1', [legacy.id])).rows[0].status_id,
      legacy.status_id,
    );
  } finally {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
  }
});
