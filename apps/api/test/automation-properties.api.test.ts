import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AutomationWorker} from '../src/modules/automation/worker';
import {issueFixture,response} from './issues-fixture';

test('entity property steps write project and related-user properties with the rule actor’s permissions',async t=>{
  const f=await issueFixture(t);
  const worker=f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const memberIssue=await response<{key:string}>(await f.request(f.member,f.list,'POST',{title:'Оформить приёмку витрины'}),201);
  const project='/projects/'+f.main.id;
  const rules=project+'/automation/rules';
  const make=(steps:unknown[])=>f.request(f.admin,rules,'POST',{name:'Проверка доставки',trigger:{kind:'manual'},steps});
  const property=(target:string,key:string,value:string)=>({kind:'property',target,key,value});
  assert.equal((await make([property('stranger','delivery','value')])).status,400);
  const run=async(steps:unknown[])=>{
    const rule=await response<{id:string}>(await make(steps),201);
    const job=await response<{id:string}>(await f.request(f.member,'/issues/'+memberIssue.key+'/automation/rules/'+rule.id+'/run','POST',{}),202);
    await worker.tick();
    return (await f.db.pool.query('SELECT status,code FROM automation_runs WHERE id=$1',[job.id])).rows[0];
  };
  assert.deepEqual(await run([
    property('project','delivery-stage','{"label":"Приёмка","complete":false}'),
    property('actor','recent-delivery','{{issue.key}}'),
  ]),{status:'success',code:null});
  assert.deepEqual((await response<{value:unknown}>(await f.request(f.member,project+'/properties/delivery-stage'),200)).value,
    {label:'Приёмка',complete:false});
  assert.equal((await response<{value:string}>(await f.request(f.admin,'/users/'+f.admin.id+'/properties/recent-delivery'),200)).value,memberIssue.key);
  assert.deepEqual(await run([property('reporter','recent-delivery','{{issue.key}}')]),{status:'failed',code:'FORBIDDEN'});
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  assert.deepEqual(await run([property('reporter','recent-delivery','{{issue.key}}')]),{status:'success',code:null});
  assert.equal((await response<{value:string}>(await f.request(f.member,'/users/'+f.member.id+'/properties/recent-delivery'),200)).value,memberIssue.key);
  const audits=await f.db.pool.query<{action:string}>(`SELECT action FROM audit_entries WHERE via='system' AND actor_id=$1
    AND action LIKE 'issue-extras.%properties.%' ORDER BY action`,[f.admin.id]);
  assert.deepEqual(audits.rows.map(r=>r.action),[
    'issue-extras.project-properties.edit','issue-extras.user-properties.edit','issue-extras.user-properties.manage',
  ]);
});
