import {until} from './fixtures/webhooks';
import {AutomationWorker} from '../src/modules/automation/worker';
import {createApp} from '../src/bootstrap';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import type {AutomationRule,AutomationRun,Issue,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';

test('worker commits each action with its journal, suppresses feedback, and blocks a rule at the monthly execution ceiling',async t=>{
  const f=await issueFixture(t);
  const rules='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,rules,'POST',{name:'Курьер назначен',
    trigger:{kind:'events',events:['issue.created','issue.commented']},steps:[{kind:'comment',body:'Получена {{issue.summary}}'}]}),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Заявка с кириллицей'}),201);
  async function waitRun(issueId:string,status:string) {
    for(let i=0;i<140;i++){
      const runs=await response<Page<AutomationRun>>(await f.request(f.admin,rules+'/'+rule.id+'/runs'),200);
      const run=runs.items.find(item=>item.issueId===issueId && item.status===status);
      if(run) return run;
      await delay(80);
    }
    assert.fail('Expected run status '+status);
  }
  const run=await waitRun(issue.id,'success');
  assert.equal(run.steps,2);
  assert.deepEqual(run.trace,[{step:0,issueId:issue.id,issueKey:issue.key,kind:'comment',outcome:'completed'}]);
  assert.equal((await f.db.pool.query('SELECT body FROM issue_comments WHERE issue_id=$1',[issue.id])).rows[0]?.body,'Получена Заявка с кириллицей');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const usage=await response<{steps:number;monthlyLimit:number;executions:number}>(
    await f.request(f.admin,'/admin/automation/limits','PUT',{monthlyLimit:1,version:0}),200);
  assert.deepEqual([usage.steps,usage.monthlyLimit,usage.executions],[2,1,1]);
  const second=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Следующее отправление'}),201);
  await waitRun(second.id,'limited');
  assert.equal((await f.db.pool.query('SELECT id FROM issue_comments WHERE issue_id=$1',[second.id])).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT id FROM automation_runs WHERE rule_id=$1',[rule.id])).rowCount,2);
});

test('a disabled actor, stale version and partial action failure leave issues unchanged',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',{name:'Назначение',
    trigger:{kind:'manual'},steps:[{kind:'comment',body:'Черновик'},{kind:'transition',statusId:randomUUID()}]}),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Пересмотр выпуска'}),201);
  async function queue(version:number){
    const {rows:[row]}=await f.db.pool.query<{id:string}>(`INSERT INTO automation_runs(rule_id,rule_version,source,project_id,issue_id,initiator_id,context)
      VALUES($1,$2,$3,$4,$5,$6,'{"event":"manual","inputs":{}}') RETURNING id`,[rule.id,version,randomUUID(),f.main.id,issue.id,f.member.id]);
    return row!.id;
  }
  async function waitStatus(id:string,expected:string){
    for(let i=0;i<120;i++){
      const {rows:[run]}=await f.db.pool.query<{status:string}>('SELECT status FROM automation_runs WHERE id=$1',[id]);
      if(run?.status===expected)return;
      await delay(80);
    }
    assert.fail('Expected '+expected);
  }
  await waitStatus(await queue(rule.version),'failed');
  assert.equal((await f.db.pool.query('SELECT id FROM issue_comments WHERE issue_id=$1',[issue.id])).rowCount,0);
  await waitStatus(await queue(rule.version-1),'skipped');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.admin.id]);
  await waitStatus(await queue(rule.version),'failed');
  assert.equal((await f.db.pool.query('SELECT id FROM issue_comments WHERE issue_id=$1',[issue.id])).rowCount,0);
});

test('journal identifies failed and rolled-back steps and charges only work preceding the business failure',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,path,'POST',{name:'Частичный сбой',trigger:{kind:'manual'},
    steps:[{kind:'comment',body:'Откатить'},{kind:'transition',statusId:randomUUID()}]}),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Отчёт об ошибке'}),201);
  const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  const audit=await until(async()=>{
    const page=await response<Page<AutomationRun>>(await f.request(f.admin,path+'/'+rule.id+'/runs'),200);
    return page.items.find(r=>r.id===run.id && r.status==='failed');
  },'failed audit');
  assert.equal(audit.steps,2);
  assert.deepEqual(audit.trace.map(e=>[e.kind,e.outcome]),[['comment','rolledBack'],['transition','failed']]);
  assert.equal((await f.db.pool.query('SELECT id FROM issue_comments WHERE issue_id=$1',[issue.id])).rowCount,0);
});

test('a new application instance claims work left queued by a stopped worker exactly once',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  const rule=await response<AutomationRule>(await f.request(f.admin,'/projects/'+f.main.id+'/automation/rules','POST',
    {name:'После перезапуска',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Готово после перезапуска'}]}),201);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Отложенный запуск'}),201);
  const run=await response<{id:string}>(await f.request(f.member,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  assert.equal((await f.db.pool.query('SELECT status FROM automation_runs WHERE id=$1',[run.id])).rows[0]?.status,'queued');
  const replica=await createApp();
  try {
    await replica.listen(0,'127.0.0.1');
    await until(async()=>(await f.db.pool.query("SELECT id FROM automation_runs WHERE id=$1 AND status='success'",[run.id])).rows[0],'replica did not execute');
    assert.equal((await f.db.pool.query('SELECT id FROM issue_comments WHERE issue_id=$1',[issue.id])).rowCount,1);
  } finally {await replica.close();}
});

test('two replicas competing across projects commit only the final site execution',async t=>{
  const f=await issueFixture(t);
  await f.app.get(AutomationWorker).onModuleDestroy();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/automation/limits','PUT',{monthlyLimit:1,version:0}),200);
  const other=await f.project('HUB');
  for(const project of [f.main,other]){
    const path='/projects/'+project.id;
    const rule=await response<AutomationRule>(await f.request(f.admin,path+'/automation/rules','POST',
      {name:'Последний запуск месяца',trigger:{kind:'manual'},steps:[{kind:'comment',body:'Принято'}]}),201);
    const issue=await response<Issue>(await f.request(f.admin,path+'/issues','POST',{title:'Рейс со склада '+project.key}),201);
    await response(await f.request(f.admin,'/issues/'+issue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
  }
  const replicas=[f.app,await createApp()];
  try {
    const workers=replicas.map(app=>app.get(AutomationWorker));
    await replicas[1]!.init();
    await workers[1]!.onModuleDestroy();
    await Promise.all(workers.map(worker=>worker.tick()));
    await f.db.pool.query("UPDATE automation_runs SET ready_at=statement_timestamp() WHERE status='queued'");
    await workers[0]!.tick();
    const jobs=await f.db.pool.query('SELECT status,steps FROM automation_runs ORDER BY status');
    assert.deepEqual(jobs.rows,[{status:'limited',steps:0},{status:'success',steps:2}]);
    assert.equal((await f.db.pool.query('SELECT id FROM issue_comments')).rowCount,1);
    const usage=await response<{executions:number;steps:number}>(await f.request(f.admin,'/admin/automation/usage'),200);
    assert.deepEqual([usage.executions,usage.steps],[1,2]);
  } finally {
    await replicas[1]!.close();
  }
});
