import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {settleBackfills} from '../src/core/backfills';
import '../src/generated/features';
import {migrate} from '../src/migrate';

const run=promisify(execFile);

test('forms migrations preserve the real demo seed and leave old issues without form responses',async ()=>{
  const url=new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin=new Pool({connectionString:url.toString()});
  const name='taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname='/'+name;
  const pool=new Pool({connectionString:url.toString()});
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(pool,'3900');
    const seed=()=>run('pnpm',['run','seed'],{
      cwd:join(__dirname,'..'),timeout:20_000,
      env:{...process.env,DATABASE_URL:url.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'},
    });
    await seed();
    await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id)
      SELECT p.id,n,'Отправление со станции Бремен '||n,t.id,s.id,r.id,p.lead_id,CASE WHEN n=1 THEN p.lead_id END
      FROM projects p CROSS JOIN generate_series(1,2) n
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
    const snapshot=()=>pool.query(`SELECT p.id,p.key,p.name,p.lead_id,i.id AS issue_id,
      i.number,i.title,i.type_id,i.status_id,i.assignee_id,i.updated_at FROM projects p
      JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`);
    const before=(await snapshot()).rows;
    assert.deepEqual(before.map(row=>row.key),['MOB','MOB','OPS','OPS']);
    await migrate(pool);
    await seed();
    assert.deepEqual((await snapshot()).rows,before);
    assert.equal((await pool.query(`SELECT FROM issues WHERE coalesce(form_count,open_form_count,submitted_form_count,locked_form_count)
      IS NOT NULL`)).rowCount,0);
    for (const table of ['form_templates','issue_forms']) assert.equal((await pool.query('SELECT FROM '+table)).rowCount,0);
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  }
});

test('compact form search backfills old responses and follows their state and removal',async ()=>{
  const root=new URL(process.env.DATABASE_URL!);
  const admin=new Pool({connectionString:root.toString()});
  const name='taskcup_case_'+randomUUID().replaceAll('-','');
  root.pathname='/'+name;
  const pool=new Pool({connectionString:root.toString()});
  try {
    await admin.query('CREATE DATABASE '+name);
    await migrate(pool,'3908');
    await run('pnpm',['run','seed'],{
      cwd:join(__dirname,'..'),timeout:20_000,
      env:{...process.env,DATABASE_URL:root.toString(),DEMO_ADMIN_PASSWORD:'test-admin-password',DEMO_USER_PASSWORD:'test-user-password'},
    });
    const {rows:[response]}=await pool.query<{id:string;issue_id:string}>(`WITH issue AS (
      INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,'Акт приёмки для архива',t.id,s.id,r.id,p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='OPS'
      RETURNING id,project_id,type_id
    ), form AS (
      INSERT INTO form_templates(project_id,type_id,name,description,fields,access,enabled,lock_on_submit)
      SELECT project_id,type_id,'Старая форма','','[]','limited',true,false FROM issue RETURNING id
    )
    INSERT INTO issue_forms(issue_id,template_id,name,description,fields,status,lock_on_submit)
    SELECT issue.id,form.id,'Старая форма','','[]','submitted',false FROM issue,form RETURNING id,issue_id`);
    assert.ok(response);
    await migrate(pool);
    const counts=async ()=>(await pool.query(`SELECT form_count,open_form_count,submitted_form_count,locked_form_count
      FROM query_document_issue_rows WHERE id=$1`,[response.issue_id])).rows[0];
    assert.deepEqual(await counts(),{form_count:null,open_form_count:null,submitted_form_count:null,locked_form_count:null});
    await settleBackfills(pool);
    assert.deepEqual(await counts(),{form_count:1,open_form_count:null,submitted_form_count:1,locked_form_count:null});
    await pool.query("UPDATE issue_forms SET status='open' WHERE id=$1",[response.id]);
    assert.deepEqual(await counts(),{form_count:1,open_form_count:1,submitted_form_count:null,locked_form_count:null});
    await pool.query('DELETE FROM issue_forms WHERE id=$1',[response.id]);
    assert.deepEqual(await counts(),{form_count:null,open_form_count:null,submitted_form_count:null,locked_form_count:null});
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  }
});
