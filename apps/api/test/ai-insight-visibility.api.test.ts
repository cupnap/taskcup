import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import test,{type TestContext} from 'node:test';
import type {AiJob,Issue} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {AiJobs} from '../src/modules/ai';
import {InsightVisibilityRetention} from '../src/modules/ai-drafts/retention';
import {allowViewerAssignment,issueFixture,response,type IssueTestUser} from './issues-fixture';

const fixture='http://ai-fixture:8058';
async function setup(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['projectInsights'],
    provider:'openai',endpoint:fixture+'/drafts-'+randomUUID()+'/v1',model:'taskcup-demo',embeddingModel:null,
    monthlyUserCredits:20,monthlySiteCredits:100,
  }),200);
  async function settled(actor:IssueTestUser,id:string) {
    for (let attempt=0;attempt<150;attempt++) {
      const job=await response<AiJob>(await f.request(actor,'/ai/jobs/'+id),200);
      if (job.status==='failed' || job.status==='succeeded') return job;
      await delay(100);
    }
    assert.fail('AI job did not settle');
  }
  async function generate(actor:IssueTestUser,activate=false) {
    const job=await response<AiJob>(await f.request(actor,'/ai/jobs','POST',{
      feature:'projectInsights',prompt:'Покажи задачи по статусам',projectId:f.main.id,language:'ru'}),202);
    if (activate) await f.app.get(AiJobs).activate(job.id);
    const result=await settled(actor,job.id);
    assert.equal(result.output?.feature,'projectInsights',JSON.stringify(result));
    return result;
  }
  const total=(job:AiJob)=>job.output?.feature==='projectInsights'
    ? job.output.chart?.points.reduce((sum,point)=>sum+point.count,0) : null;
  const changes=async()=>(await f.db.pool.query('SELECT kind,revision::text,purge_after FROM ai_insight_visibility_changes WHERE project_id=$1 ORDER BY revision',[f.main.id])).rows;
  return {...f,settled,generate,total,changes};
}

test('Insight generation and reread accept extra bindings in the composed visibility fragment',async t=>{
  const f=await setup(t);
  await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать схему стеллажей нового склада'}),201);
  const access=f.app.get(AccessService);
  const visibility=access.issueVisibilityGroups.bind(access);
  t.mock.method(access,'issueVisibilityGroups',(...args:Parameters<typeof visibility>)=>{
    const fragment=visibility(...args);
    if (!fragment) return;
    const bindings=[...fragment.values];
    const project='$'+bindings.push(f.main.id);
    const include='$'+bindings.push(true);
    return {
      sql:`SELECT g.* FROM (${fragment.sql}) g WHERE g.id=${project}::uuid AND ${include}::boolean`,
      values:bindings,
    };
  });
  const generated=await f.generate(f.viewer);
  assert.equal(f.total(generated),1);
  assert.equal(f.total(await f.settled(f.viewer,generated.id)),1);
});

test('V1 an issue.view rule ABA around a reassignment still invalidates a participant-scoped summary',async t=>{
  const f=await setup(t);
  await allowViewerAssignment(f.db);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','role:member','assignee'] WHERE action='issue.view'`);
  const a=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Проверить документы на груз',assigneeId:f.viewer.id}),201);
  await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Согласовать время разгрузки',assigneeId:f.viewer.id}),201);
  const job=await f.generate(f.viewer);
  t.diagnostic('fresh total='+f.total(job)+' changes='+JSON.stringify(await f.changes()));
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','role:member'] WHERE action='issue.view'`);
  const patched=await f.request(f.member,'/issues/'+a.key,'PATCH',{assigneeId:f.member.id});
  t.diagnostic('reassign status='+patched.status);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','role:member','assignee'] WHERE action='issue.view'`);
  const hidden=await f.request(f.viewer,'/issues/'+a.key);
  const again=await f.settled(f.viewer,job.id);
  t.diagnostic('changes='+JSON.stringify(await f.changes())+' viewer GET '+a.key+'='+hidden.status+
    ' reread status='+again.status+' error='+again.error+' total='+f.total(again));
  assert.equal(hidden.status,404);
  assert.equal(again.error,'AI_CONTEXT_CHANGED','summary counting an issue the viewer can no longer see is served');
});

test('V1 a project permission scheme ABA around a reporter change still invalidates a participant-scoped summary',async t=>{
  const f=await setup(t);
  const {rows:[project]}=await f.db.pool.query<{scheme:string}>('SELECT permission_scheme_id AS scheme FROM projects WHERE id=$1',[f.main.id]);
  const {rows:[copy]}=await f.db.pool.query<{id:string}>(`INSERT INTO permission_schemes(name)
    SELECT name||' (без авторов)' FROM permission_schemes WHERE id=$1 RETURNING id`,[project!.scheme]);
  await f.db.pool.query(`INSERT INTO permission_rules(scheme_id,action,principals)
    SELECT $2,action,CASE WHEN action='issue.view' THEN ARRAY['role:admin','role:member'] ELSE principals END
    FROM permission_rules WHERE scheme_id=$1`,[project!.scheme,copy!.id]);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','role:member','author'] WHERE action='issue.view' AND scheme_id=$1`,[project!.scheme]);
  const a=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить акт приёмки поддонов'}),201);
  await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Обновить график смен кладовщиков'}),201);
  await f.db.pool.query('UPDATE issues SET author_id=$2 WHERE project_id=$1',[f.main.id,f.viewer.id]);
  const job=await f.generate(f.viewer);
  assert.equal(f.total(job),2);
  await f.db.pool.query('UPDATE projects SET permission_scheme_id=$2 WHERE id=$1',[f.main.id,copy!.id]);
  await f.db.pool.query('UPDATE issues SET author_id=$2 WHERE id=$1',[a.id,f.member.id]);
  await f.db.pool.query('UPDATE projects SET permission_scheme_id=$2 WHERE id=$1',[f.main.id,project!.scheme]);
  assert.equal((await f.request(f.viewer,'/issues/'+a.key)).status,404);
  const again=await f.settled(f.viewer,job.id);
  assert.equal(again.error,'AI_CONTEXT_CHANGED','summary counting an issue the viewer can no longer see is served');
});

test('V2 a visibility change rolled back after the snapshot keeps the summary',async t=>{
  const f=await setup(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Секретная поставка'}),201);
  await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Обычная поставка'}),201);
  const writer=await f.db.pool.connect();
  let job:AiJob;
  try {
    await writer.query('BEGIN');
    await writer.query('UPDATE issues SET archived_at=now() WHERE id=$1',[issue.id]);
    job=await f.generate(f.viewer,true);
    await writer.query('ROLLBACK');
  } finally {
    writer.release();
  }
  const again=await f.settled(f.viewer,job.id);
  t.diagnostic('fresh total='+f.total(job)+' after rollback status='+again.status+' error='+again.error+' changes='+JSON.stringify(await f.changes()));
  assert.equal(again.status,'succeeded');
});

test('V3 a change committed before the snapshot keeps the summary through retention',async t=>{
  const f=await setup(t);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Секретная поставка'}),201);
  await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Обычная поставка'}),201);
  await f.db.pool.query('UPDATE issues SET archived_at=now() WHERE id=$1',[issue.id]);
  const job=await f.generate(f.viewer);
  const retention=f.app.get(InsightVisibilityRetention);
  const marked=await retention.purge();
  const {rows:[timing]}=await f.db.pool.query<{expires:string;purge:string;gap:string}>(`SELECT j.expires_at::text expires,
    min(c.purge_after)::text purge,(min(c.purge_after)-j.expires_at)::text gap FROM ai_jobs j, ai_insight_visibility_changes c
    WHERE j.id=$1 AND c.project_id=$2 GROUP BY j.expires_at`,[job.id,f.main.id]);
  const again=await f.settled(f.viewer,job.id);
  t.diagnostic('total='+f.total(job)+' marked='+marked+' timing='+JSON.stringify(timing)+' reread='+again.status);
  assert.equal(f.total(job),1);
  assert.equal(again.status,'succeeded');
});
