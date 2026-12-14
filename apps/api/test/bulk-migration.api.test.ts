import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';

test('bulk upgrade preserves the real demo seed and legacy work item history', async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-','');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString:url.toString()});
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  });
  for (const key of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD']) {
    const previous = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  await admin.query('CREATE DATABASE ' + name);
  await migrate(pool,'2100');
  await seed(pool);
  const {rows:[issue]} = await pool.query<{id:string; author_id:string}>(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,description)
    SELECT p.id,1,t.id,s.id,r.id,'Сверить каталог поставок',p.lead_id,'Принять склад на дежурство'
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default JOIN issue_priorities r ON r.is_default
    WHERE p.key='OPS' RETURNING id,author_id`);
  await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value)
    VALUES($1,$2,'title',to_jsonb('Проверить каталог'::text),to_jsonb('Сверить каталог поставок'::text))`,[issue!.id,issue!.author_id]);
  const snapshot = async () => (await pool.query(`
    SELECT (SELECT jsonb_agg(jsonb_build_array(id,key,name,lead_id) ORDER BY id) FROM projects) AS projects,
      (SELECT jsonb_agg(jsonb_build_array(id,email,name,active) ORDER BY id) FROM users) AS users,
      (SELECT jsonb_agg(jsonb_build_array(id,project_id,number,title,description,status_id) ORDER BY id) FROM issues) AS issues,
      (SELECT jsonb_agg(jsonb_build_array(issue_id,field,old_value,new_value) ORDER BY id) FROM issue_history) AS history`)).rows;
  const before = await snapshot();
  assert.equal((await pool.query("SELECT to_regclass('bulk_tasks') AS name")).rows[0]?.name,null);
  await migrate(pool,'2101');
  const {rows:[task]} = await pool.query<{id:string}>(`
    INSERT INTO bulk_tasks(actor_id,credential,kind,operation,notify,total)
    VALUES($1,'{}','edit','{"kind":"edit","fields":{"labels":["проверено"]}}',true,1) RETURNING id`,[issue!.author_id]);
  await pool.query(`INSERT INTO bulk_task_items(task_id,item_index,issue_id,project_id)
    SELECT $1,0,id,project_id FROM issues WHERE id=$2`,[task!.id,issue!.id]);
  await migrate(pool);
  assert.deepEqual(await snapshot(),before);
  const {rows:[preserved]} = await pool.query(`
    SELECT t.state,t.operation,i.issue_id,o.last_dispatch
    FROM bulk_tasks t JOIN bulk_task_items i ON i.task_id=t.id JOIN bulk_task_owners o USING(actor_id)
    WHERE t.id=$1`,[task!.id]);
  assert.deepEqual(preserved,{
    state:'queued',operation:{kind:'edit',fields:{labels:['проверено']}},issue_id:issue!.id,last_dispatch:'0',
  });
});
