import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {Backfills,settleBackfills} from '../src/core/backfills';
import '../src/generated/features';
import {pendingLegacyExecutionsSql, waitingForAutomationMeter} from '../src/modules/automation/queue-backfill';
import {AutomationRunRetention} from '../src/modules/automation/retention';
import {reserveWebhookAdmission, WebhookThrottled} from '../src/modules/automation/webhook-admission';
import {AutomationWorker} from '../src/modules/automation/worker';
import {migrate} from '../src/migrate';
import {createTestServer} from './harness';
import {issueFixture,rejected,response} from './issues-fixture';
import {withSeedBefore} from './automation-migration-fixture';

async function snapshot(pool: Pool) {
  const {rows} = await pool.query(`SELECT p.id AS project_id,p.key,p.name,p.lead_id,i.id AS issue_id,
    i.number,i.title,i.type_id,i.status_id,i.assignee_id,i.updated_at
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`);
  return rows;
}

test('2600 preserves the real demo seed and starts automation with no rules, runs or usage', async () => {
  await withSeedBefore('2600',async(pool,seed)=>{
    await pool.query(
      `INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id)
        SELECT p.id,n,'Маршрут курьеров ' || n,t.id,s.id,r.id,p.lead_id,CASE WHEN n=1 THEN p.lead_id END
        FROM projects p CROSS JOIN generate_series(1,2) n
        JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`,
    );
    const before = await snapshot(pool);
    assert.deepEqual(before.map(row => row.key), ['MOB', 'MOB', 'OPS', 'OPS']);
    await migrate(pool);
    await seed();
    assert.deepEqual(await snapshot(pool), before);
    assert.deepEqual((await pool.query("SELECT to_regclass('automation_rules')::text AS rules")).rows,
      [{rules: 'automation_rules'}]);
    for (const table of ['automation_rules', 'automation_runs', 'automation_usage'])
      assert.deepEqual((await pool.query('SELECT * FROM '+table)).rows, []);
  });
});

test('2800 preserves the demo seed and an enabled rule with its pending run',async()=>{
  await withSeedBefore('2800',async(pool,seed)=>{
    const {rows:[rule]}=await pool.query<{id:string;project_id:string}>(`INSERT INTO automation_rules(
      name,project_id,project_ids,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
      SELECT 'Старое правило склада',id,ARRAY[id],true,lead_id,lead_id,false,'{"kind":"manual","inputs":[]}',
        '[{"kind":"comment","body":"Принято"}]' FROM projects WHERE key='OPS' RETURNING id,project_id`);
    const {rows:[job]}=await pool.query<{id:string}>(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,context)
      VALUES($1,1,'manual:existing',$2,'{"event":"manual","inputs":{}}') RETURNING id`,[rule!.id,rule!.project_id]);
    const before=await snapshot(pool);
    await migrate(pool);
    await seed();
    assert.deepEqual(await snapshot(pool),before);
    assert.deepEqual((await pool.query('SELECT enabled,folder,labels,webhook_secret_hash FROM automation_rules WHERE id=$1',[rule!.id])).rows,
      [{enabled:true,folder:null,labels:[],webhook_secret_hash:null}]);
    assert.deepEqual((await pool.query('SELECT status,checkpoint,worklog_restriction FROM automation_runs WHERE id=$1',[job!.id])).rows,
      [{status:'queued',checkpoint:null,worklog_restriction:null}]);
  });
});

test('2811 preserves the original monthly meter through legacy rule edits and run deletion during the fill',async()=>{
  await withSeedBefore('2811',async(pool,seed)=>{
    const {rows:[rule]}=await pool.query<{id:string;project_id:string}>(`INSERT INTO automation_rules(
      name,project_id,project_ids,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
      SELECT 'Обработка старых отгрузок',id,ARRAY[id],true,lead_id,lead_id,false,'{"kind":"manual","inputs":[]}',
        '[{"kind":"comment","body":"Принято"}]' FROM projects WHERE key='OPS' RETURNING id,project_id`);
    const {rows:[queued]}=await pool.query<{id:string}>(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps)
      VALUES($1,1,'manual:existing',$2,'queued',1),($1,1,'manual:completed',$2,'success',2) RETURNING id`,[rule!.id,rule!.project_id]);
    await pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps,created_at)
      SELECT $1::uuid,1,'manual:legacy:'||n,$2::uuid,'success',1,now() FROM generate_series(1,510) n
      UNION ALL SELECT $1::uuid,1,'manual:previous-month',$2::uuid,'success',1,
        (date_trunc('month',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')-interval '1 day'`,[rule!.id,rule!.project_id]);
    const {rows:[siteRule]} = await pool.query<{id:string}>(`INSERT INTO automation_rules(
      name,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
      SELECT 'Учёт по всем складам',true,lead_id,lead_id,false,'{"kind":"manual","inputs":[]}','[]'
      FROM projects WHERE key='MOB' RETURNING id`);
    await pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps)
      VALUES($1,1,'manual:site',$2,'success',1)`,[siteRule!.id,rule!.project_id]);
    const {rows:[retiredRule]} = await pool.query<{id:string}>(`INSERT INTO automation_rules(
      name,project_id,project_ids,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
      SELECT 'Устаревший учёт отгрузок',project_id,project_ids,enabled,actor_id,owner_id,false,trigger,steps
      FROM automation_rules WHERE id=$1 RETURNING id`,[rule!.id]);
    await pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps)
      VALUES($1,1,'manual:archived',$2,'success',1)`,[retiredRule!.id,rule!.project_id]);
    await pool.query(`INSERT INTO automation_usage(month,steps) VALUES(date_trunc('month',now() AT TIME ZONE 'UTC')::date,515)`);
    await pool.query(`INSERT INTO automation_outgoing_jobs(id,run_id,name,step,project_id,state)
      VALUES(gen_random_uuid(),$1,'automation.request',1,$2,'sending')`,[queued!.id,rule!.project_id]);
    const before=await snapshot(pool);
    await migrate(pool);
    assert.deepEqual((await pool.query('SELECT queue_owner FROM automation_runs WHERE id=$1',[queued!.id])).rows,
      [{queue_owner:null}]);
    assert.equal(await waitingForAutomationMeter(pool),true);
    const queueCap = process.env.AUTOMATION_WEBHOOK_PROJECT_QUEUE;
    process.env.AUTOMATION_WEBHOOK_PROJECT_QUEUE='1';
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assert.rejects(reserveWebhookAdmission(client,rule!.id,'legacy-full',[rule!.project_id],false),WebhookThrottled);
    } finally {
      await client.query('ROLLBACK');
      client.release();
      if (queueCap===undefined) delete process.env.AUTOMATION_WEBHOOK_PROJECT_QUEUE;
      else process.env.AUTOMATION_WEBHOOK_PROJECT_QUEUE=queueCap;
    }
    const {rows:[newRun]}=await pool.query<{queue_owner:string}>(`INSERT INTO automation_runs(
      rule_id,rule_version,source,project_id,status,steps)
      VALUES($1,1,'manual:new-during-fill',$2,'queued',0) RETURNING queue_owner`,[rule!.id,rule!.project_id]);
    assert.equal(newRun?.queue_owner,rule!.project_id);
    const check = () => pool.query(`SELECT convalidated FROM pg_constraint WHERE conrelid='automation_runs'::regclass
      AND conname='automation_runs_reserved_mail_count_check'`);
    assert.deepEqual((await check()).rows,[{convalidated:false}]);
    await assert.rejects(pool.query('UPDATE automation_runs SET reserved_mail_count=-1 WHERE id=$1',[queued!.id]),{code:'23514'});
    await pool.query('UPDATE automation_rules SET project_id=NULL,project_ids=NULL,version=version+1 WHERE id=$1',[rule!.id]);
    await pool.query("DELETE FROM automation_runs WHERE source IN ('manual:legacy:42','manual:site','manual:archived')");
    await pool.query('DELETE FROM automation_rules WHERE id IN ($1,$2)',[siteRule!.id,retiredRule!.id]);
    assert.deepEqual((await pool.query(`
      SELECT (${pendingLegacyExecutionsSql()})::int AS site_key,(${pendingLegacyExecutionsSql('$1')})::int AS project_key
      `,[rule!.project_id])).rows,[{site_key:514,project_key:513}]);
    await settleBackfills(pool);
    await pool.query("DELETE FROM automation_runs WHERE source='manual:completed'");
    await settleBackfills(pool);
    assert.equal(await waitingForAutomationMeter(pool),false);
    assert.deepEqual((await check()).rows,[{convalidated:true}]);
    assert.deepEqual((await pool.query('SELECT queue_owner FROM automation_runs WHERE id=$1',[queued!.id])).rows,
      [{queue_owner:rule!.project_id}]);
    assert.equal((await pool.query('SELECT 1 FROM automation_runs WHERE queue_owner IS NULL LIMIT 1')).rowCount,0);
    assert.deepEqual((await pool.query(`
      SELECT attnotnull FROM pg_attribute WHERE attrelid='automation_runs'::regclass AND attname='queue_owner'
    `)).rows,[{attnotnull:true}]);
    assert.equal((await pool.query('SELECT 1 FROM automation_removed_legacy_runs LIMIT 1')).rowCount,0);
    await seed();
    assert.deepEqual(await snapshot(pool),before);
    for(const queue of ['automation_run_queue_owners','automation_outgoing_queue_owners']){
      assert.deepEqual((await pool.query('SELECT queue_owner FROM '+queue)).rows,[{queue_owner:rule!.project_id}]);
    }
    assert.deepEqual((await pool.query('SELECT queue_owner,executions::int FROM automation_project_usage ORDER BY queue_owner')).rows,
      [{queue_owner:'00000000-0000-0000-0000-000000000000',executions:1},{queue_owner:rule!.project_id,executions:513}]);
    assert.deepEqual((await pool.query('SELECT steps::int,executions::int FROM automation_usage')).rows,
      [{steps:515,executions:514}]);
    assert.equal((await pool.query('SELECT state FROM automation_outgoing_jobs')).rows[0]!.state,'sending');
  });
});

test('upgraded automation executes legacy and new runs while the journal fills and enforces the monthly cap',async t=>{
  const token=randomBytes(32).toString('hex');
  let ruleId:string|undefined;
  let projectId:string|undefined;
  const server=await createTestServer(async()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {rows:[owner]}=await legacy.query<{id:string}>(`INSERT INTO users(name,email,sysadmin)
        VALUES('Диспетчер терминала','dispatcher@example.test',true) RETURNING id`);
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [owner!.id,tokenHash(token)]);
      const {rows:[project]}=await legacy.query<{id:string}>(`INSERT INTO projects(key,name,lead_id)
        VALUES('DOCK','Ночная отгрузка',$1) RETURNING id`,[owner!.id]);
      projectId=project!.id;
      await legacy.query("INSERT INTO project_members VALUES($1,$2,'admin')",[projectId,owner!.id]);
      const {rows:[issue]}=await legacy.query<{id:string}>(`
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Проверить приём контейнеров',p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.id=$1 RETURNING id`,[projectId]);
      const {rows:[rule]}=await legacy.query<{id:string}>(`INSERT INTO automation_rules(
        name,project_id,project_ids,enabled,actor_id,owner_id,notify_on_error,trigger,steps)
        VALUES('Подтвердить отгрузку',$1,ARRAY[$1::uuid],true,$2,$2,false,'{"kind":"manual","inputs":[]}',
          '[{"kind":"log","message":"Контейнер отправлен"}]') RETURNING id`,[projectId,owner!.id]);
      ruleId=rule!.id;
      await legacy.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,issue_id,initiator_id,context,status,steps)
        VALUES($1,1,'manual:legacy-queued',$2,$3,$4,'{"event":"manual","inputs":{}}','queued',0),
          ($1,1,'manual:legacy-removed',$2,$3,$4,'{}','success',2),($1,1,'manual:legacy-completed',$2,$3,$4,'{}','success',2)`,
      [ruleId,projectId,issue!.id,owner!.id]);
    } finally {
      await legacy.end();
    }
    const app=await createApp();
    await app.get(Backfills).onModuleDestroy();
    await app.get(AutomationWorker).onModuleDestroy();
    return app;
  },undefined,'2811');
  t.after(()=>server.close());
  const {db:{pool}}=server;
  const worker=server.app.get(AutomationWorker);
  const call=(path:string,method='GET',body?:unknown)=>fetch(server.base+path,{
    method,headers:{cookie:'taskcup_session='+token,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'},
    body:body===undefined?undefined:JSON.stringify(body),
  });
  const site='/admin/automation';
  const project='/projects/'+projectId+'/automation';
  await pool.query("DELETE FROM automation_runs WHERE source='manual:legacy-removed'");
  await response(await call(site+'/limits','PUT',{version:0,monthlyLimit:4}),200);
  await response(await call(project+'/limits','PUT',{version:0,monthlyLimit:4,inherit:false}),200);
  const launch=()=>call('/issues/DOCK-1/automation/rules/'+ruleId+'/run','POST',{});
  const started=await response<{id:string}>(await launch(),202);
  assert.equal(await waitingForAutomationMeter(pool),true);
  assert.equal(await worker.tick(),true,'a queued job must advance before the journal fill finishes');
  assert.equal(await worker.tick(),true,'both legacy and newly inserted jobs are runnable');
  assert.deepEqual((await pool.query("SELECT status FROM automation_runs WHERE id=$1 OR source='manual:legacy-queued'",[started.id])).rows,
    [{status:'success'},{status:'success'}]);
  const extra=await response<{id:string}>(await launch(),202);
  assert.equal(await worker.tick(),true);
  assert.deepEqual((await pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[extra.id])).rows,
    [{status:'limited',code:'AUTOMATION_LIMIT'}]);
  assert.equal(await waitingForAutomationMeter(pool),true);
  for (const root of [site,project])
    assert.equal((await response<{executions:number}>(await call(root+'/usage'),200)).executions,4);
  await settleBackfills(pool);
  for (const root of [site,project])
    assert.equal((await response<{executions:number}>(await call(root+'/usage'),200)).executions,4);
});

test('an instance administrator can version and validate journal retention, which purges finished runs in batches',async t=>{
  const f=await issueFixture(t);
  const retention=f.app.get(AutomationRunRetention);
  await retention.onModuleDestroy();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const path='/admin/automation/retention';
  const settings={version:0,days:14};
  assert.deepEqual(await response(await f.request(f.admin,path),200),{version:0,days:365});
  await rejected(await f.request(f.member,path,'PUT',settings),403,'FORBIDDEN');
  assert.deepEqual(await response(await f.request(f.admin,path,'PUT',settings),200),{version:1,days:14});
  await rejected(await f.request(f.admin,path,'PUT',settings),409,'AUTOMATION_RETENTION_STALE');
  await rejected(await f.request(f.admin,path,'PUT',{version:1,days:-14}),400,'INVALID_INPUT');
  const {id}=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',{
    name:'Архив проверки отгрузок',trigger:{kind:'manual'},steps:[{kind:'log',message:'Сверка завершена'}],
  }),201);
  await f.db.pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps,created_at,ready_at)
    SELECT $1::uuid,1,'legacy-finished:'||n,$2::uuid,CASE WHEN n%7=0 THEN 'failed' ELSE 'success' END,1,now()-interval '21 days',now()
    FROM generate_series(1,1002) n
    UNION ALL SELECT $1,1,'recent-finished',$2,'success',1,now()-interval '10 days',now()
    UNION ALL SELECT $1,1,'paused',$2,'queued',1,now()-interval '21 days','infinity'::timestamptz`,[id,f.main.id]);
  await f.db.pool.query(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,status,steps,created_at,finished_at)
    VALUES($1,1,'recently-resumed',$2,'success',2,now()-interval '21 days',now())`,[id,f.main.id]);
  // The pending run must survive regardless of its age.
  assert.equal(await retention.purge(),1000);
  assert.equal(await retention.purge(),2);
  assert.equal(await retention.purge(),0);
  assert.deepEqual((await f.db.pool.query('SELECT source,status FROM automation_runs ORDER BY source')).rows,
    [{source:'paused',status:'queued'},{source:'recent-finished',status:'success'},{source:'recently-resumed',status:'success'}]);
  assert.deepEqual((await f.db.pool.query("SELECT action FROM audit_entries WHERE route LIKE '%/admin/automation/retention' AND method='PUT' AND outcome='success'")).rows,
    [{action:'automation.admin'}]);
});

for(const monthlyLimit of [null,0,321]) {
  test('2814 retires plan and billing, preserves the demo seed and explicit limit '+monthlyLimit,async()=>{
    await withSeedBefore('2814',async(pool,seed)=>{
      await pool.query("UPDATE automation_limits SET plan='premium',allow_overage=true,monthly_limit=$1",[monthlyLimit]);
      await pool.query("INSERT INTO automation_usage(month,steps,overage_steps,threshold) VALUES('2026-11-01',49,12,100)");
      await pool.query(`INSERT INTO automation_project_usage(month,queue_owner,executions)
        SELECT DATE '2026-11-01',id,5 FROM projects UNION ALL SELECT DATE '2026-11-01','00000000-0000-0000-0000-000000000000',2`);
      const before=await snapshot(pool);
      await migrate(pool);
      await seed();
      assert.deepEqual(await snapshot(pool),before);
      assert.deepEqual((await pool.query('SELECT singleton,monthly_limit,version FROM automation_limits')).rows,[{
        singleton:true,monthly_limit:monthlyLimit,version:0,
      }]);
      assert.deepEqual((await pool.query(`SELECT to_jsonb(automation_usage)-'overage_steps' AS usage FROM automation_usage`)).rows,[{
        usage:{month:'2026-11-01',steps:49,executions:12,threshold:0},
      }]);
      assert.deepEqual((await pool.query(`SELECT l.plan,l.allow_overage,u.overage_steps::int
        FROM automation_limits l LEFT JOIN automation_usage u ON u.month='2026-11-01'`)).rows,[{
        plan:'premium',allow_overage:true,overage_steps:12,
      }]);
      await pool.query(`INSERT INTO automation_usage(month,steps,overage_steps) VALUES('2026-12-01',3,1)
        ON CONFLICT(month) DO UPDATE SET overage_steps=automation_usage.overage_steps+excluded.overage_steps`);
      assert.deepEqual((await pool.query("SELECT executions::int FROM automation_usage WHERE month='2026-12-01'")).rows,[{executions:0}]);
    });
  });
}
