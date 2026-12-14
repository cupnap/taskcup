import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {AgentProfile,AutomationRule,DeliveredEvent,Issue,IssueComment} from '@taskcup/shared';
import {AutomationEvents} from '../src/modules/automation/triggers';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';
import {until} from './fixtures/webhooks';

test('A queued agent answer cannot resume a rule after its triggering comment becomes private',async t=>{
  const f=await issueFixture(t);
  const events=f.app.get(AutomationEvents);
  events.onModuleDestroy();
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const endpoint='http://ai-fixture:8058/agent-'+randomUUID()+'/v1';
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['agent'],monthlyUserCredits:5,monthlySiteCredits:10,
    provider:'openai',endpoint,model:'taskcup-demo',embeddingModel:null,
  }),200);
  const agent=await response<AgentProfile>(await f.request(f.admin,'/projects/'+f.main.id+'/agents','POST',{
    name:'Диспетчер склада',description:'Сверка приёмки',instructions:'Собери общедоступные сведения.',enabled:true,execution:'builtIn',
  }),201);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING",[f.main.id,agent.accountId]);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать рейс'}),201);
  const comments='/issues/'+issue.key+'/comments';
  const rules='/projects/'+f.main.id+'/automation/rules';
  const rule=await response<AutomationRule>(await f.request(f.admin,rules,'POST',{
    name:'Проверить рейс',trigger:{kind:'events',events:['issue.commented']},steps:[
      {kind:'extension',name:'ai-agents.assign',config:{agentId:agent.id,prompt:'Проверь график.'}},
      {kind:'edit',fields:{description:'{{agentResponse}} / {{comment.body}}'}},
    ],
  }),201);
  const comment=await response<IssueComment>(await f.request(f.member,comments,'POST',{body:'График согласован'}),201);
  const {rows:[event]}=await f.db.pool.query<DeliveredEvent>(
    "SELECT id,type,payload FROM outbox_events WHERE type='issue.commented' AND payload->>'commentId'=$1",[comment.id]);
  await events.enqueue(event!);
  assert.equal(await worker.tick(),true);
  const run=async()=>(await f.db.pool.query<{status:string;code:string|null;deferred:boolean;ready:boolean}>(
    `SELECT status,code,coalesce(checkpoint #>> '{agent,sessionId}',context #>> '{agentContinuation,sessionId}') IS NOT NULL AS deferred,
      ready_at<=statement_timestamp() AS ready FROM automation_runs WHERE rule_id=$1`,
    [rule.id])).rows[0];
  assert.equal((await run())?.deferred,true);
  await response(await f.request(f.member,comments+'/'+comment.id,'PATCH',{
    version:comment.version,visibility:{type:'internal'},body:'Закрытый график смены 4810',
  }),200);
  await until(async()=>(await run())?.ready || undefined,'agent continuation is ready',15000);
  await worker.tick();
  assert.deepEqual(await run(),{status:'failed',code:'AUTOMATION_COMMENT_VISIBILITY',deferred:false,ready:true});
  const detail=await response<Issue>(await f.request(f.viewer,'/issues/'+issue.key),200);
  assert.equal(detail.description,'');
});
