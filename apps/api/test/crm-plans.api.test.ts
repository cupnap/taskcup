import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createApp} from '../src/bootstrap';
import {Backfills,settleBackfills} from '../src/core/backfills';
import {CrmRecords} from '../src/modules/crm/records';
import {seed} from '../src/seed';
import {capturePlans} from './fixtures/plan-capture';
import {withWebhookEnv} from './fixtures/webhooks';
import {createTestServer} from './harness';

test('the CRM journal keeps legacy rows and follows issue audiences through an upgrade, assignment, archive, move and deletion',async t=>{
  withWebhookEnv(t,{DEMO_ADMIN_PASSWORD:'legacy-test-admin',DEMO_USER_PASSWORD:'legacy-test-user'});
  type Fixture={project:string;issue:string;owner:string;other:string;connection:string;level:string};
  let fixture:Fixture|undefined;
  const server=await createTestServer(async()=>{
    const app=await createApp();
    app.get(Backfills).onApplicationBootstrap=async()=>{};
    return app;
  },undefined,'4099',async pool=>{
    await seed(pool);
    const {rows:[issue]}=await pool.query<Omit<Fixture,'connection'|'level'>>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,38,t.id,s.id,r.id,'Проверить повреждение контейнера',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'
      RETURNING project_id AS project,id AS issue,author_id AS owner,
        (SELECT id FROM users WHERE email='oleg@taskcup.test') AS other`);
    assert.ok(issue);
    const {rows:[connection]}=await pool.query<{id:string}>(`
      INSERT INTO crm_connections(project_id,name,provider,base_url,status_map)
      VALUES($1,'Заявки по перевозкам','zendesk','https://support.example.test','{}') RETURNING id`,[issue.project]);
    const {rows:[level]}=await pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Доступ службы безопасности',ARRAY['user:'||$2]) RETURNING id`,[issue.project,issue.other]);
    await pool.query(`
      INSERT INTO crm_records(project_id,connection_id,record_id,issue_id,target_issue_id,delivery_revision,state)
      VALUES($1,$2,'702331',$3,NULL,1,'linked'),($1,$2,'702332',NULL,$3,1,'pending'),($1,$2,'702333',NULL,NULL,1,'pending')`,
    [issue.project,connection!.id,issue.issue]);
    fixture={...issue,connection:connection!.id,level:level!.id};
  });
  t.after(server.close);
  assert.ok(fixture);
  const {project,issue,owner,other,connection,level}=fixture;
  const actor={id:owner,sessionId:'',sysadmin:false};
  const {pool}=server.db;
  const records=server.app.get(CrmRecords);
  const list=()=>records.list(actor,project,{limit:50}).then(page=>page.items.map(row=>row.recordId).sort());
  const all=['702331','702332','702333'];
  const unbound=['702333'];

  assert.deepEqual(await list(),all,'records must be available while the background backfill is incomplete');
  await pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1',[issue,level]);
  await settleBackfills(pool);
  const projected=await capturePlans(/crm_journal_scope/,list);
  assert.equal(projected.plans.length,1);
  assert.deepEqual(projected.result,unbound,'the backfill must use the current security level');

  await pool.query(`
    UPDATE permission_rules SET principals=ARRAY['author','assignee'] WHERE action='issue.view'
      AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[project]);
  await pool.query('UPDATE issues SET security_level_id=NULL,author_id=$2 WHERE id=$1',[issue,other]);
  assert.deepEqual(await list(),unbound);
  await pool.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[issue,owner]);
  assert.deepEqual(await list(),all);
  await pool.query('UPDATE issues SET author_id=$2 WHERE id=$1',[issue,owner]);
  assert.deepEqual(await list(),all,'an issue matching author and assignee appears once');
  await pool.query('UPDATE issues SET assignee_id=NULL WHERE id=$1',[issue]);
  assert.deepEqual(await list(),all);
  await pool.query('UPDATE issues SET archived_at=now() WHERE id=$1',[issue]);
  assert.deepEqual(await list(),unbound);
  await pool.query('UPDATE issues SET archived_at=NULL WHERE id=$1',[issue]);
  assert.deepEqual(await list(),all);
  for (const key of ['OPS','MOB']) {
    await pool.query(`
      UPDATE issues i SET project_id=p.id,type_id=t.id,status_id=s.id,priority_id=r.id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE i.id=$1 AND p.key=$2`,[issue,key]);
    assert.deepEqual(await list(),key==='OPS'?unbound:all);
  }
  await pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1',[issue]);
  assert.deepEqual(await list(),unbound);
  await pool.query('DELETE FROM issues WHERE id=$1',[issue]);
  assert.deepEqual(await list(),unbound,'an orphaned pending target must remain hidden');
  await pool.query('UPDATE crm_connections SET enabled=false,deleted_at=now() WHERE id=$1',[connection]);
  assert.deepEqual(await list(),[]);
});
