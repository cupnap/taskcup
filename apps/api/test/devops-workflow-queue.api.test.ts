import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { Issue, WorkflowScheme } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { createApp } from '../src/bootstrap';
import { lockSeeds } from '../src/core/outbox/claims';
import { DevopsWorkflowTriggers } from '../src/modules/devops/workflow-triggers';
import { until } from './fixtures/webhooks';
import { issueFixture, response } from './issues-fixture';

async function fixture(t:TestContext) {
  const f = await issueFixture(t);
  const {secret} = await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',
    {name:'Конвейер проверки правок',scopes:['write']}),201);
  const issue = (projectId:string,index:number) => f.request(f.admin,'/projects/'+projectId+'/issues','POST',
    {title:'Проверка комплектующих №'+index}).then(r=>response<Issue>(r,201));
  const rule = async (item:Issue) => {
    const statuses = await response<{id:string}[]>(await f.request(f.admin,'/issues/'+item.key+'/transitions'),200);
    const toStatusId = statuses.find(row=>row.id!==item.statusId)!.id;
    return {event:'devops.build.successful',fromStatusId:item.statusId,toStatusId};
  };
  const rules = (projectId:string,version:number,items:unknown[]) => f.request(f.admin,
    '/projects/'+projectId+'/devops/workflow-triggers','PUT',{version,rules:items}).then(r=>response(r,200));
  const build = (projectId:string,items:Issue[]) => fetch(f.base+'/projects/'+projectId+'/devops/bulk',{
    method:'POST',headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:JSON.stringify({records:items.map((item,index)=>({
      kind:'build',provider:'github',pipelineId:'сверка-поставок',externalId:String(index+1),sequence:100,
      displayName:'Сборка для '+item.key+' — сверка поставок',status:'successful',lastUpdated:'2026-11-20T07:05:00Z',
      issueKeys:[item.key],
    }))}),
  }).then(r=>response(r,202));
  const cursor = async (projectId:string) => until(async ()=>{
    const current = await f.db.pool.query(`SELECT FROM outbox_events e JOIN outbox_consumers c
      ON c.consumer='devops.workflow' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)
      WHERE e.type='devops.changed' AND e.payload->>'projectId'=$1`,[projectId]);
    if (current.rowCount) return true;
  },'DevOps workflow consumer did not accept the project event',20_000);
  return {...f,issue,rule,rules,build,cursor};
}

const outboxLock = (client:PoolClient,operation:'lock'|'unlock') =>
  client.query('SELECT pg_advisory_'+operation+'(hashtextextended($1,$2))',['devops.workflow',lockSeeds.live]);
const workerLock = (client:PoolClient,operation:'lock'|'unlock') =>
  client.query('SELECT pg_advisory_'+operation+'(hashtext($1))',['devops.workflow.items']);

test('a CI backlog in project A gives project B a turn before exhausting A',async t=>{
  const f = await fixture(t);
  const other = await f.project('YARD');
  const work:Issue[] = [];
  for (let index=0;index<24;index++) work.push(await f.issue(f.main.id,index));
  const yard = await f.issue(other.id,24);
  await f.rules(f.main.id,0,[await f.rule(work[0]!)]);
  await f.rules(other.id,0,[await f.rule(yard)]);
  const barrier = await f.db.pool.connect();
  try {
    await workerLock(barrier,'lock');
    await f.build(f.main.id,work);
    await f.build(other.id,[yard]);
    await f.cursor(other.id);
  } finally {
    await workerLock(barrier,'unlock');
    barrier.release();
  }

  const completed = await until(async ()=>{
    const {rows} = await f.db.pool.query<{issue_id:string}>(`SELECT issue_id FROM issue_history
      WHERE issue_id=ANY($1::uuid[]) AND field='statusId' AND old_value<>'null'::jsonb ORDER BY created_at,id`,
    [[...work,yard].map(issue=>issue.id)]);
    if (rows.length===work.length+1) return rows.map(row=>row.issue_id);
  },'Expected every queued CI transition to finish',20_000);
  assert.ok(completed.indexOf(yard.id)<work.length,'B received a turn only after all 24 issues in A transitioned');
});

test('editing a development rule while a build is queued still applies the current rule',async t=>{
  const f = await fixture(t);
  const item = await f.issue(f.main.id,1);
  const rule = await f.rule(item);
  const choices = await response<{id:string}[]>(await f.request(f.admin,'/issues/'+item.key+'/transitions'),200);
  const updated = {...rule,toStatusId:choices.find(choice=>choice.id!==rule.toStatusId)!.id};
  await f.rules(f.main.id,0,[rule]);
  const barrier = await f.db.pool.connect();
  try {
    await workerLock(barrier,'lock');
    await outboxLock(barrier,'lock');
    try {
      await f.build(f.main.id,[item]);
      await f.rules(f.main.id,1,[]);
    } finally {
      await outboxLock(barrier,'unlock');
    }
    await f.cursor(f.main.id);
    await f.rules(f.main.id,2,[updated]);
  } finally {
    await workerLock(barrier,'unlock');
    barrier.release();
  }
  await until(async ()=>{
    const current = await response<Issue>(await f.request(f.admin,'/issues/'+item.key),200);
    if (current.statusId===updated.toStatusId) return true;
  },'The queued build did not apply the current rule after editing',8000);
});

test('development transitions apply workflow conditions and required field validators',async t=>{
  const f = await fixture(t);
  const {rows:[workflow]} = await f.db.pool.query<{live:WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1',[f.main.id]);
  const scheme = workflow!.live;
  const target = scheme.statuses.find(status=>status.category==='done')!;
  for (const edge of scheme.workflows[0]!.transitions.filter(edge=>edge.to===target.id)) {
    edge.requiredFields = ['description'];
    edge.onlyAuthor = true;
  }
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1',[f.main.id,scheme]);
  const omitted = await f.issue(f.main.id,1);
  const documented = async (actor:typeof f.admin) => response<Issue>(
    await f.request(actor,f.list,'POST',{title:'Подтвердить поступление',description:'Акт №26 подписан'}),201);
  const allowed = await documented(f.admin);
  const blockedByCondition = await documented(f.member);
  await f.rules(f.main.id,0,[{event:'devops.build.successful',fromStatusId:allowed.statusId,toStatusId:target.id}]);
  await f.build(f.main.id,[omitted,blockedByCondition,allowed]);

  await until(async ()=>{
    const current = await response<Issue>(await f.request(f.admin,'/issues/'+allowed.key),200);
    if (current.statusId===target.id) return true;
  },'A build did not advance the work item that passed the validators',8000);
  for (const skipped of [omitted,blockedByCondition]) {
    const current = await response<Issue>(await f.request(f.admin,'/issues/'+skipped.key),200);
    assert.equal(current.statusId,skipped.statusId);
  }
});

test('a disabled rule owner cannot apply an already queued development transition',async t=>{
  const f = await fixture(t);
  const item = await f.issue(f.main.id,1);
  const rule = await f.rule(item);
  await f.rules(f.main.id,0,[rule]);
  const barrier = await f.db.pool.connect();
  try {
    await workerLock(barrier,'lock');
    await f.build(f.main.id,[item]);
    await f.cursor(f.main.id);
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.admin.id]);
  } finally {
    await workerLock(barrier,'unlock');
    barrier.release();
  }
  await until(async ()=>{
    const {rows:[job]} = await f.db.pool.query<{state:string}>('SELECT state FROM devops_workflow_jobs WHERE id=$1',[f.main.id]);
    if (job?.state==='completed') return true;
  },'The worker did not finish the disabled owner’s job',8000);
  const current = await response<Issue>(await f.request(f.viewer,'/issues/'+item.key),200);
  assert.equal(current.statusId,item.statusId);
});

test('a replacement workflow worker resumes a staged build after outbox retention',async t=>{
  const f = await fixture(t);
  const item = await f.issue(f.main.id,1);
  const rule = await f.rule(item);
  await f.rules(f.main.id,0,[rule]);
  const read = async () => response<Issue>(await f.request(f.viewer,'/issues/'+item.key),200);
  const barrier = await f.db.pool.connect();
  try {
    await workerLock(barrier,'lock');
    await f.build(f.main.id,[item]);
    await f.cursor(f.main.id);
    assert.equal((await read()).statusId,item.statusId,'Intake must commit without running the transition');
    await f.app.get(DevopsWorkflowTriggers).onModuleDestroy();
    await f.db.pool.query(`DELETE FROM outbox_events
      WHERE type='devops.changed' AND payload->>'projectId'=$1`,[f.main.id]);
  } finally {
    await workerLock(barrier,'unlock');
    barrier.release();
  }
  const replica = await createApp();
  try {
    await replica.init();
    await until(async ()=>{
      if ((await read()).statusId===rule.toStatusId) return true;
    },'The replacement worker did not resume the staged build',8000);
    const history = await f.db.pool.query("SELECT id FROM issue_history WHERE issue_id=$1 AND field='statusId'",[item.id]);
    assert.equal(history.rowCount,1);
  } finally {
    await replica.close();
  }
});
