import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import test,{type TestContext} from 'node:test';
import type {AiJob,AutomationRule,Dashboard,DashboardData,Issue} from '@taskcup/shared';
import {DiagnosticTelemetry} from '../src/core/diagnostics/telemetry';
import {AiJobs} from '../src/modules/ai';
import {allowViewerAssignment,issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';

const fixture='http://ai-fixture:8058';
async function setup(t:TestContext,mode='drafts') {
  const f=await issueFixture(t);
  const scenario=mode+'-'+randomUUID();
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['automationDraft','backlogDraft','projectInsights'],
    provider:'openai',endpoint:fixture+'/'+scenario+'/v1',model:'taskcup-demo',embeddingModel:null,
    monthlyUserCredits:20,monthlySiteCredits:100,
  }),200);
  const path='/projects/'+f.main.id;
  const start=(actor:IssueTestUser,feature:string,prompt:string|undefined,projectId=f.main.id)=>
    f.request(actor,'/ai/jobs','POST',{feature,prompt,projectId,language:'ru'});
  async function settled(actor:IssueTestUser,id:string) {
    for (let attempt=0;attempt<150;attempt++) {
      const job=await response<AiJob>(await f.request(actor,'/ai/jobs/'+id),200);
      if (job.status==='failed' || job.status==='succeeded') return job;
      await delay(100);
    }
    assert.fail('AI draft did not settle');
  }
  const apply=(actor:IssueTestUser,id:string,kind:string,body:unknown)=>
    f.request(actor,path+'/ai-drafts/'+id+'/'+kind,'POST',body);
  const create=(title:string)=>f.request(f.member,f.list,'POST',{title}).then(result=>response<Issue>(result,201));
  async function conceal(issue:Issue) {
    const {id:levelId}=await response<{id:string}>(await f.request(f.admin,path+'/permission-levels','POST',{
      name:'Внутренняя проверка · '+issue.key,principals:['role:admin'],
    }),201);
    await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId}),204);
  }
  return {...f,path,scenario,start,settled,apply,create,conceal};
}

test('Natural-language automation is reviewed in the project scope and starts disabled after one confirmation',async t=>{
  const f=await setup(t);
  const prompt='Когда задача только создана, добавь комментарий о проверке накладной.';
  const pending=await response<AiJob>(await f.start(f.admin,'automationDraft',prompt),202);
  await rejected(await f.start(f.member,'automationDraft',prompt),403,'FORBIDDEN');
  const hidden=await f.start(f.outsider,'automationDraft',prompt);
  const missing=await f.start(f.outsider,'automationDraft',prompt,randomUUID());
  assert.equal(hidden.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  await rejected(await f.start(f.admin,'automationDraft',prompt,'bad-id'),400,'INVALID_INPUT');
  const draft=await f.settled(f.admin,pending.id);
  assert.equal(draft.output?.feature,'automationDraft',JSON.stringify(draft));
  const {rule}=draft.output;
  assert.equal(rule.enabled,false);
  assert.deepEqual(rule.scope,{kind:'projects',projectIds:[f.main.id]});
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.admin,f.path+'/automation/rules'),200)).items,[]);
  await rejected(await f.apply(f.member,pending.id,'automation',{confirm:true,rule}),403,'FORBIDDEN');
  await rejected(await f.apply(f.admin,pending.id,'automation',{confirm:false,rule}),400,'INVALID_INPUT');
  const confirmed=await f.apply(f.admin,pending.id,'automation',{
    confirm:true,rule:{...rule,name:'Сверка при создании задачи',enabled:true},
  });
  const saved=await response<AutomationRule>(confirmed,201);
  assert.equal(saved.enabled,false);
  assert.equal(saved.name,'Сверка при создании задачи');
  assert.deepEqual(saved.steps,rule.steps);
  await rejected(await f.apply(f.admin,pending.id,'automation',{confirm:true,rule}),409,'CONFLICT');
  const audit=await f.db.pool.query(
    "SELECT object_id FROM audit_entries WHERE project_id=$1 AND action='automation.manage' AND object_id=$2 AND method='POST'",
    [f.main.id,saved.id],
  );
  assert.equal(audit.rowCount,1);
});

test('Spec-to-backlog keeps drafts private, atomically creates selected epics and stories, and rejects replay',async t=>{
  const f=await setup(t);
  const prompt='Регламент склада: ' + ('Согласовать разгрузку и складской учёт. '.repeat(120));
  const pending=await response<AiJob>(await f.start(f.member,'backlogDraft',prompt),202);
  await rejected(await f.start(f.viewer,'backlogDraft',prompt),403,'FORBIDDEN');
  await rejected(await f.start(f.member,'backlogDraft',' '),400,'INVALID_INPUT');
  const draft=await f.settled(f.member,pending.id);
  assert.equal(draft.output?.feature,'backlogDraft',JSON.stringify(draft));
  assert.equal(draft.output.items.length,3);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,0);
  const payload={confirm:true,indexes:[0,1],edits:[{index:1,title:'Перепроверить перемещение тары',description:'Сверить акты.'}]};
  const hidden=await f.apply(f.admin,pending.id,'backlog',payload);
  const missing=await f.apply(f.admin,randomUUID(),'backlog',payload);
  assert.equal(hidden.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  await rejected(await f.apply(f.member,'bad-id','backlog',payload),400,'INVALID_INPUT');
  await rejected(await f.apply(f.viewer,pending.id,'backlog',payload),403,'FORBIDDEN');
  await rejected(await f.apply(f.member,pending.id,'backlog',{confirm:true,indexes:[1]}),400,'INVALID_INPUT');
  const applied=await Promise.all([f.apply(f.member,pending.id,'backlog',payload),f.apply(f.member,pending.id,'backlog',payload)]);
  assert.deepEqual(applied.map(res=>res.status).sort(),[201,409]);
  const {items}=await response<{items:Issue[]}>(applied.find(res=>res.status===201)!,201);
  assert.deepEqual(items.map(item=>item.title),['Учёт поставок','Перепроверить перемещение тары']);
  assert.equal(items[0]?.type.epic,true);
  assert.equal(items[1]?.parentId,items[0]?.id);
  assert.equal(items[1]?.authorId,f.member.id);
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,2);
});

test('Spec-to-backlog retains both credits when project access is revoked during an answered request',async t=>{
  const f=await setup(t,'slow');
  const job=await response<AiJob>(await f.start(f.member,'backlogDraft','Согласовать складской учёт и возврат тары.'),202);
  const calls=()=>fetch(fixture+'/'+f.scenario+'/calls').then(result=>response<unknown[]>(result,200));
  for (let attempt=0;(await calls()).length===0 && attempt<100;attempt++) await delay(25);
  assert.equal((await calls()).length,1);
  await response(await f.request(f.admin,f.path+'/members/'+f.member.id,'DELETE'),204);
  assert.deepEqual(await f.settled(f.member,job.id),{id:job.id,feature:'backlogDraft',status:'failed',error:'AI_CONTEXT_CHANGED',output:null});
  const {user}=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  const {site}=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  assert.deepEqual([user.credits,site.credits],[1,1]);
});

test('AI jobs distinguish a provider failure from a Taskcup SQL failure and log safe diagnostics',async t=>{
  const f=await setup(t,'redirect');
  const marker='private-ai-request-'+randomUUID();
  const start=()=>f.start(f.viewer,'projectInsights',marker).then(result=>response<AiJob>(result,202));
  const providerFailure=await f.settled(f.viewer,(await start()).id);
  assert.equal(providerFailure.error,'AI_PROVIDER_UNAVAILABLE');
  await f.db.pool.query('ALTER TABLE ai_insight_visibility_changes RENAME COLUMN revision TO unavailable_revision');
  const taskcupFailure=await f.settled(f.viewer,(await start()).id);
  assert.equal(taskcupFailure.error,'AI_INTERNAL_ERROR',JSON.stringify(taskcupFailure));
  const records=f.app.get(DiagnosticTelemetry).recentLogs().filter(log=>log.event==='ai_job_failed');
  assert.deepEqual(records.map(({level,source,feature,errorClass,sqlState})=>({level,source,feature,errorClass,sqlState})),[
    {level:'warn',source:'provider',feature:'projectInsights',errorClass:'AiProviderFailure',sqlState:undefined},
    {level:'error',source:'taskcup',feature:'projectInsights',errorClass:'DatabaseError',sqlState:'42703'},
  ]);
  assert.doesNotMatch(JSON.stringify(records),/private-ai-request|unavailable_revision|\/v1/u);
  const calls=await response<unknown[]>(await fetch(fixture+'/'+f.scenario+'/calls'),200);
  assert.equal(calls.length,1);
});

test('Project insights count only visible work and drop completed and in-flight results when visibility changes',async t=>{
  const f=await setup(t,'slow');
  const first=await f.create('Согласовать приемку контейнера');
  const second=await f.create('Запросить опись для рейса');
  const secret=await f.create('Уточнить закрытую цену на рампе');
  await f.conceal(secret);
  const prompt='Покажи распределение задач по статусам';
  const pending=await response<AiJob>(await f.start(f.viewer,'projectInsights',prompt),202);
  const visible=await f.settled(f.viewer,pending.id);
  assert.equal(visible.output?.feature,'projectInsights',JSON.stringify(visible));
  assert.equal(visible.output.chart?.groupBy,'status');
  assert.equal(visible.output.chart?.points.reduce((total,row)=>total+row.count,0),2);
  const hidden=await f.start(f.outsider,'projectInsights',prompt);
  const missing=await f.start(f.outsider,'projectInsights',prompt,randomUUID());
  assert.equal(hidden.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  const inFlight=await response<AiJob>(await f.start(f.viewer,'projectInsights',prompt),202);
  let calls:unknown[]=[];
  for (let attempt=0;attempt<150 && calls.length<2;attempt++) {
    calls=await response<unknown[]>(await fetch(fixture+'/'+f.scenario+'/calls'),200);
    if (calls.length<2) await delay(25);
  }
  assert.equal(calls.length,2);
  assert.doesNotMatch(JSON.stringify(calls),/закрытую цену|@example\.test/u);
  await f.conceal(first);
  await response(await f.request(f.admin,'/issues/'+secret.key+'/security','PUT',{levelId:null}),204);
  for (const id of [pending.id,inFlight.id]) {
    const invalid=await f.settled(f.viewer,id);
    assert.equal(invalid.output,null);
    assert.equal(invalid.error,'AI_CONTEXT_CHANGED');
  }
  assert.equal((await response<Issue>(await f.request(f.viewer,'/issues/'+second.key),200)).id,second.id);
});

test('Natural-language chart filters intersect visible issues and respect the assignee directory',async t=>{
  const f=await setup(t);
  const scoped=async (title:string,assigneeId:string)=>response<Issue>(await f.request(f.member,f.list,'POST',{title,assigneeId}),201);
  await scoped('Сверить накладную на складе',f.member.id);
  const older=await scoped('Архивная накладная за июль',f.member.id);
  await f.db.pool.query("UPDATE issues SET created_at=clock_timestamp()-interval '20 days' WHERE id=$1",[older.id]);
  await scoped('Проверить пломбу на грузовике',f.member.id);
  const hidden=await scoped('Закрытая накладная дежурного',f.admin.id);
  await f.conceal(hidden);
  const departed=await scoped('Накладная без доступа к справочнику',f.admin.id);
  await f.db.pool.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[departed.id,f.outsider.id]);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.viewer.id,f.main.id]);
  const pending=await response<AiJob>(await f.start(f.viewer,'projectInsights',
    'Накладные по исполнителям за последние семь дней'),202);
  const result=await f.settled(f.viewer,pending.id);
  assert.equal(result.output?.feature,'projectInsights',JSON.stringify(result));
  assert.equal(result.output.chart?.groupBy,'assignee');
  assert.deepEqual(result.output.chart.points,[{label:'Ведущий Карандашей',count:1},{label:'Скрытый исполнитель',count:1}]);
});

test('A completed text-filtered chart remains a dated snapshot after an unrelated title edit',async t=>{
  const f=await setup(t);
  const issue=await f.create('Сверить накладную на складе');
  const pending=await response<AiJob>(await f.start(f.viewer,'projectInsights',
    'Накладные по исполнителям за последние семь дней'),202);
  const result=await f.settled(f.viewer,pending.id);
  assert.equal(result.output?.feature,'projectInsights');
  assert.equal(result.output.chart?.points.reduce((sum,point)=>sum+point.count,0),1);
  await response(await f.request(f.member,'/issues/'+issue.key,'PATCH',{title:'Проверить надпись на пломбе'}),200);
  assert.deepEqual(await f.settled(f.viewer,pending.id),result);
  assert.ok(result.output.generatedAt && Number.isFinite(Date.parse(result.output.generatedAt)));
});

test('An assignment committed after the insight snapshot only invalidates participant-scoped results',async t=>{
  const f=await setup(t);
  await allowViewerAssignment(f.db);
  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','role:member','assignee']
    WHERE action='issue.view'`);
  const issue=await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Проверить документы на груз',assigneeId:f.viewer.id,
  }),201);
  await response(await f.request(f.member,f.list,'POST',{
    title:'Согласовать время разгрузки',assigneeId:f.viewer.id,
  }),201);
  const writer=await f.db.pool.connect();
  let partial:AiJob;
  let full:AiJob;
  try {
    await writer.query('BEGIN');
    await writer.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[issue.id,f.member.id]);
    async function generate(actor:IssueTestUser) {
      const job=await response<AiJob>(await f.start(actor,'projectInsights','Покажи задачи по статусам'),202);
      // The open write transaction intentionally holds back outbox delivery.
      await f.app.get(AiJobs).activate(job.id);
      const result=await f.settled(actor,job.id);
      assert.equal(result.output?.feature,'projectInsights',JSON.stringify(result));
      assert.equal(result.output.chart?.points.reduce((sum,point)=>sum+point.count,0),2);
      return result;
    }
    partial=await generate(f.viewer);
    full=await generate(f.member);
    await writer.query('COMMIT');
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  const invalid=await f.settled(f.viewer,partial.id);
  assert.equal(invalid.output,null);
  assert.equal(invalid.error,'AI_CONTEXT_CHANGED');
  assert.deepEqual(await f.settled(f.member,full.id),full);
});

test('Dashboard chart drafts save as standard gadgets and recompute data for a shared viewer',async t=>{
  const f=await setup(t);
  const dashboard=await response<Dashboard>(await f.request(f.admin,'/dashboards','POST',{
    name:'Контроль приёмки',share:{kind:'project',id:f.main.id},
  }),201);
  const issue=await f.create('Проверить груз на складе');
  const hidden=await f.create('Проверить секретный груз');
  const older=await f.create('Проверить груз прошлого месяца');
  await f.db.pool.query("UPDATE issues SET created_at=clock_timestamp()-interval '30 days' WHERE id=$1",[older.id]);
  await f.conceal(hidden);
  const path='/dashboards/'+dashboard.id;
  const prompt={feature:'projectInsights',projectId:f.main.id,dashboardId:dashboard.id,
    language:'ru',prompt:'График дашборда с грузами по статусам за последнюю неделю'};
  const start=(actor:IssueTestUser,input:unknown=prompt)=>f.request(actor,'/ai/jobs','POST',input);
  const pending=await response<AiJob>(await start(f.admin),202);
  await rejected(await start(f.viewer),403,'FORBIDDEN');
  await rejected(await start(f.admin,{...prompt,dashboardId:'bad-id'}),400,'INVALID_INPUT');
  const draft=await f.settled(f.admin,pending.id);
  assert.equal(draft.output?.feature,'projectInsights',JSON.stringify(draft));
  const widget=draft.output?.widget;
  assert.equal(widget?.kind,'distribution');
  assert.equal(widget.source.kind,'tql');
  assert.match(widget.source.q,/created >= -7d/u);
  assert.doesNotMatch(widget.source.q,/секретный/u);
  assert.deepEqual((await response<Dashboard>(await f.request(f.admin,path),200)).widgets,[]);
  const changes={version:dashboard.version,widgets:[widget]};
  await rejected(await f.request(f.viewer,path,'PATCH',changes),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,path,'PATCH',{...changes,widgets:[{...widget,text:'Недопустимый снимок'}]}),400,'INVALID_INPUT');
  const updated=await response<Dashboard>(await f.request(f.admin,path,'PATCH',changes),200);
  await rejected(await f.request(f.admin,path,'PATCH',changes),409,'CONFLICT');
  assert.deepEqual(updated.widgets,[widget]);
  const query=(actor:IssueTestUser)=>f.request(actor,path+'/data').then(result=>response<DashboardData>(result,200));
  const count=({widgets}:DashboardData)=>widgets[0]?.rows.reduce((sum,row)=>sum+Number(row.count),0);
  assert.equal(count(await query(f.admin)),2);
  assert.equal(count(await query(f.viewer)),1);
  await f.db.pool.query('UPDATE issues SET assignee_id=$2 WHERE id=$1',[issue.id,f.outsider.id]);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.viewer.id,f.main.id]);
  await response(await f.request(f.admin,path,'PATCH',{version:updated.version,widgets:[{...widget,field:'assignee'}]}),200);
  assert.equal(count(await query(f.viewer)),1);
  assert.doesNotMatch(JSON.stringify(await query(f.viewer)),/Оператор Гобеленов/u);
  await f.conceal(issue);
  assert.equal(count(await query(f.viewer)),0);
});
