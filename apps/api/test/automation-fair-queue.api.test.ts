import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';

async function fixture(t:TestContext) {
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const flood=await f.project('FLOOD',f.outsider);
  const items=await Promise.all([
    f.request(f.outsider,'/projects/'+flood.id+'/issues','POST',{title:'Перегрузка склада'}),
    f.request(f.admin,f.list,'POST',{title:'Срочная отгрузка'}),
  ].map(async request=>response<{key:string}>(await request,201)));
  const manual=async(index:number)=>{
    const [project,actor]=index===0?[flood,f.outsider]:[f.main,f.admin];
    const {id}=await response<{id:string}>(await f.request(actor,'/projects/'+project.id+'/automation/rules','POST',{
      name:'Очередь проекта',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Обработано'}],
    }),201);
    return response<{id:string}>(await f.request(actor,'/issues/'+items[index]!.key+'/automation/rules/'+id+'/run','POST',{}),202);
  };
  const webhook=async(target:'none'|'payload'='none')=>{
    const path='/projects/'+flood.id+'/automation/rules';
    const {id}=await response<{id:string}>(await f.request(f.outsider,path,'POST',{
      name:'Входящий поток',trigger:{kind:'webhook',target},steps:[{kind:'log',message:'Принято'}],
    }),201);
    const secret=randomUUID();
    await response(await f.request(f.outsider,path+'/'+id+'/webhook-secret','POST',{secret}),204);
    return (key:string=randomUUID(),body='{}',contentType='application/json')=>fetch(f.base+'/automation/webhook/'+id,{method:'POST',headers:{
      'Content-Type':contentType,'X-Automation-Webhook-Token':secret,'Idempotency-Key':key},body});
  };
  const status=async(id:string)=>(await f.db.pool.query<{status:string}>('SELECT status FROM automation_runs WHERE id=$1',[id])).rows[0]!.status;
  return {...f,worker,flood,items,manual,webhook,status};
}

function setting(t:TestContext,key:string,value:string) {
  const old=process.env[key];
  process.env[key]=value;
  t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
}

test('garbage webhook bodies and idempotency keys fail as 4xx without consuming project admissions',async t=>{
  const f=await fixture(t);
  const webhook=await f.webhook('payload');
  const valid=JSON.stringify({issues:[f.items[0]!.key],message:'Товар на складе'});
  const rejected=[
    await webhook(randomUUID(),'['),
    await webhook(randomUUID(),'[]'),
    await webhook(randomUUID(),JSON.stringify({issues:['../Склад']})),
    await webhook(randomUUID(),valid,'text/plain'),
    await webhook('invalid key',valid),
    await webhook('long'.repeat(33),valid),
    await webhook(randomUUID(),JSON.stringify({message:'а'.repeat(1000000)})),
  ];
  for(const res of rejected) {
    assert.ok(res.status>=400 && res.status<500,`Reject malformed webhook with a client error, received ${res.status}`);
    await res.body?.cancel();
  }
  assert.equal((await f.db.pool.query('SELECT FROM automation_webhook_requests')).rowCount,0);
  await response(await webhook(randomUUID(),valid),202);
});

test('SHIP runs within two dispatches of a 300-request FLOOD webhook burst',async t=>{
  const f=await fixture(t);
  const hook=await f.webhook();
  const counts=new Map<number,number>();
  for(let i=0;i<10;i++){
    const batch=await Promise.all(Array.from({length:30},()=>hook()));
    for(const res of batch){
      counts.set(res.status,(counts.get(res.status)??0)+1);
      await res.body?.cancel();
    }
  }
  const victim=await f.manual(1);
  await f.worker.tick();
  let ticks=1;
  if(await f.status(victim.id)==='queued'){
    await f.worker.tick();
    ticks++;
  }
  assert.equal(await f.status(victim.id),'success','FLOOD blocked SHIP after two dispatches');
  t.diagnostic(`SHIP completed in ${ticks} dispatches, FLOOD accepted ${counts.get(202)??0} of 300`);
  assert.equal([...counts.keys()].every(code=>code===202||code===429),true);
  assert.ok((counts.get(202)??0)>2);
  assert.ok((counts.get(429)??0)>0);
});

test('a project dispatch lock held by another replica leaves SHIP runnable',async t=>{
  const f=await fixture(t);
  await response(await (await f.webhook())(),202);
  const ship=await f.manual(1);
  await f.db.pool.query('UPDATE automation_run_queue_owners SET last_dispatch=1 WHERE queue_owner=$1',[f.main.id]);
  const client=await f.db.pool.connect();
  let timer:NodeJS.Timeout|undefined;
  try {
    await client.query('BEGIN');
    await client.query('SELECT FROM automation_run_queue_owners WHERE queue_owner=$1 FOR UPDATE',[f.flood.id]);
    const dispatch=f.worker.tick();
    try {
      assert.equal(await Promise.race([dispatch,new Promise(resolve=>{timer=setTimeout(()=>resolve('blocked'),1000);})]),true);
      assert.equal(await f.status(ship.id),'success');
    } finally {
      clearTimeout(timer);
      await client.query('ROLLBACK');
      await dispatch;
    }
  } finally {
    client.release();
  }
});

test('webhook quotas span rules, preserve retries and limit the pending project queue',async t=>{
  setting(t,'AUTOMATION_WEBHOOK_RULE_PER_MINUTE','2');
  setting(t,'AUTOMATION_WEBHOOK_PROJECT_PER_MINUTE','3');
  setting(t,'AUTOMATION_WEBHOOK_PROJECT_QUEUE','4');
  const f=await fixture(t);
  const [one,two]=[await f.webhook(),await f.webhook()];
  const key=randomUUID();
  await response(await one(key),202);
  await response(await one(),202);
  const perRule=await one();
  assert.equal(perRule.status,429);
  assert.ok(Number(perRule.headers.get('Retry-After'))>0);
  await response(await one(key),202);
  await response(await two(),202);
  const perProject=await two();
  assert.equal(perProject.status,429);
  assert.ok(Number(perProject.headers.get('Retry-After'))>0);
  // Age requests out of the rate window while their queued runs remain pending.
  await f.db.pool.query("UPDATE automation_webhook_requests SET received_at=now()-interval '2 minutes'");
  await f.db.pool.query("UPDATE automation_webhook_project_requests SET received_at=now()-interval '2 minutes'");
  await response(await one(),202);
  const queue=await two();
  assert.equal(queue.status,429);
  assert.ok(Number(queue.headers.get('Retry-After'))>0);
  await f.worker.tick();
  await response(await two(),202);
});

test('project administrators can override the inherited ceiling without affecting another project',async t=>{
  setting(t,'AUTOMATION_PROJECT_MONTHLY_LIMIT','1');
  const f=await fixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/automation/limits','PUT',{monthlyLimit:4,version:0}),200);
  const first=await f.manual(0);
  await f.worker.tick();
  const limited=await f.manual(0);
  await f.worker.tick();
  assert.equal(await f.status(first.id),'success');
  assert.equal(await f.status(limited.id),'limited');
  const ship=await f.manual(1);
  await f.worker.tick();
  assert.equal(await f.status(ship.id),'success');
  const path='/projects/'+f.flood.id+'/automation';
  const original=await response<{monthlyLimit:number;inherit:boolean;executions:number}>(await f.request(f.outsider,path+'/usage'),200);
  assert.deepEqual([original.monthlyLimit,original.inherit,original.executions],[1,true,1]);
  const changed=await response<{monthlyLimit:number|null;inherit:boolean;version:number}>(
    await f.request(f.outsider,path+'/limits','PUT',{monthlyLimit:null,inherit:false,version:0}),200);
  assert.deepEqual([changed.monthlyLimit,changed.inherit,changed.version],[null,false,1]);
  assert.equal((await f.request(f.outsider,path+'/limits','PUT',{monthlyLimit:0,inherit:false,version:0})).status,409);
  for(let i=0;i<3;i++){
    const run=await f.manual(0);
    await f.worker.tick();
    assert.equal(await f.status(run.id),i<2?'success':'limited');
  }
  assert.equal((await response<{executions:number}>(await f.request(f.admin,'/admin/automation/usage'),200)).executions,4);
  await response(await f.request(f.admin,'/admin/automation/limits','PUT',{monthlyLimit:null,version:1}),200);
  await response(await f.request(f.outsider,path+'/limits','PUT',{monthlyLimit:null,inherit:true,version:1}),200);
  const stillLimited=await f.manual(0);
  await f.worker.tick();
  assert.equal(await f.status(stillLimited.id),'limited');

  const {rows:audit}=await f.db.pool.query(`SELECT actor_id,project_id,action
    FROM audit_entries WHERE method='PUT' AND route LIKE '%/automation/limits' ORDER BY at`);
  assert.deepEqual(audit,[
    {actor_id:f.admin.id,project_id:null,action:'automation.admin'},
    {actor_id:f.outsider.id,project_id:f.flood.id,action:'automation.manage'},
    {actor_id:f.admin.id,project_id:null,action:'automation.admin'},
    {actor_id:f.outsider.id,project_id:f.flood.id,action:'automation.manage'},
  ]);
});

test('a project without a configured cap can run beyond its former implicit ceiling',async t=>{
  const f=await fixture(t);
  await f.db.pool.query(`INSERT INTO automation_project_usage(month,queue_owner,executions)
    VALUES(date_trunc('month',now() AT TIME ZONE 'UTC')::date,$1,100000)`,[f.main.id]);
  const run=await f.manual(1);
  await f.worker.tick();
  assert.equal(await f.status(run.id),'success');
  const path='/projects/'+f.main.id+'/automation/usage';
  const usage=await response<{monthlyLimit:number|null;executions:number}>(await f.request(f.admin,path),200);
  assert.equal(usage.monthlyLimit,null);
  assert.equal(usage.executions,100001);
});

test('a delayed run resumes after site and project caps drop to zero and is counted once',async t=>{
  const f=await fixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const site='/admin/automation';
  const project='/projects/'+f.main.id+'/automation';
  const rule=await response<{id:string}>(await f.request(f.admin,project+'/rules','POST',{
    name:'Проверка после задержки',trigger:{kind:'manual'},
    steps:[{kind:'delay',seconds:60},{kind:'comment',body:'Пересчёт завершён'}],
  }),201);
  const launch=()=>f.request(f.admin,'/issues/'+f.items[1]!.key+'/automation/rules/'+rule.id+'/run','POST',{});
  const first=await response<{id:string}>(await launch(),202);
  await f.worker.tick();
  assert.equal(await f.status(first.id),'queued');
  const {rows:[queued]}=await f.db.pool.query('SELECT checkpoint IS NOT NULL AS paused FROM automation_runs WHERE id=$1',[first.id]);
  assert.equal(queued?.paused,true);
  await response(await f.request(f.admin,site+'/limits','PUT',{monthlyLimit:0,version:0}),200);
  await response(await f.request(f.admin,project+'/limits','PUT',{monthlyLimit:0,inherit:false,version:0}),200);
  const second=await response<{id:string}>(await launch(),202);
  await f.worker.tick();
  assert.equal(await f.status(second.id),'limited');
  await f.db.pool.query('UPDATE automation_runs SET ready_at=statement_timestamp() WHERE id=$1',[first.id]);
  await f.worker.tick();
  assert.equal(await f.status(first.id),'success');
  for(const path of [site,project]){
    const usage=await response<{executions:number}>(await f.request(f.admin,path+'/usage'),200);
    assert.equal(usage.executions,1);
  }
});
