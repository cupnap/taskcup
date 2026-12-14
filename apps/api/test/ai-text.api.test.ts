import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {setTimeout as pause} from 'node:timers/promises';
import type {AiJob,Issue,IssueComment,aiJobInputSchema} from '@taskcup/shared';
import type {input} from 'zod';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';

const fixtureUrl='http://ai-fixture:8058';
const draftText='Согласованный черновик. Проверьте детали перед сохранением.';

async function aiFixture(t:TestContext,mode='text',credits?:number) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  let scenario=mode+'-'+randomUUID();
  async function configure(next=scenario,version=1) {
    scenario=next;
    await response(await f.request(f.admin,'/admin/ai','PUT',{
      version,enabled:true,features:['description','summary','definition','tql','breakdown','releaseNotes'],
      provider:'openai',endpoint:fixtureUrl+'/'+scenario+'/v1',model:'taskcup-demo',embeddingModel:null,
      apiKey:'test-taskcup-provider-secret',monthlyUserCredits:credits??50,monthlySiteCredits:credits??200,
    }),200);
  }
  await configure();
  const submit=(actor:IssueTestUser,input:unknown)=>f.request(actor,'/ai/jobs','POST',input);
  const start=async (actor:IssueTestUser,payload:input<typeof aiJobInputSchema>)=>
    response<AiJob>(await submit(actor,payload),202);
  const read=async (actor:IssueTestUser,id:string)=>response<AiJob>(await f.request(actor,'/ai/jobs/'+id),200);
  async function create(title:string,other:Record<string,unknown>={}) {
    return response<Issue>(await f.request(f.admin,f.list,'POST',{title,...other}),201);
  }
  async function calls() {
    const recorded=await fetch(fixtureUrl+'/'+scenario+'/calls');
    return response<{body:{messages:{role:string;content:string}[]}}[]>(recorded,200);
  }
  async function context() {
    const request=(await calls()).at(-1)!;
    return JSON.parse(request.body.messages.find(message=>message.role==='user')!.content) as {language:string;source:unknown};
  }
  async function settled(actor:IssueTestUser,id:string) {
    for (let attempt=0;attempt<100;attempt++) {
      const job=await read(actor,id);
      if (job.status==='failed' || job.status==='succeeded') return job;
      await pause(100);
    }
    assert.fail('AI job did not complete');
  }
  async function securityLevel() {
    return (await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
      name:'Документы для руководителей',principals:['role:admin'],
    }),201)).id;
  }
  async function restrict(issue:Issue,levelId:string) {
    await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId}),204);
  }
  return {...f,submit,start,read,create,configure,calls,context,settled,securityLevel,restrict};
}

test('AI description modes return editable drafts from readable rich text and do not modify the issue',async t=>{
  const f=await aiFixture(t);
  const issue=await f.create('Проверить пломбы перед погрузкой',{description:'**Пломбы** на контейнерах'});
  const request={feature:'description',issueKey:issue.key,mode:'draft',language:'ru'} as const;
  await rejected(await f.submit(f.viewer,request),403,'FORBIDDEN');
  await rejected(await f.submit(f.outsider,request),404,'NOT_FOUND');
  await rejected(await f.submit(f.member,{...request,mode:'invented'}),400,'INVALID_INPUT');
  for (const mode of ['draft','rewrite','concise','formal','casual','proofread'] as const) {
    const job=await f.start(f.member,{...request,mode,...(mode==='rewrite' && {draft:'Вычитать перед отправкой'})});
    assert.deepEqual((await f.settled(f.member,job.id)).output,{feature:'description',text:draftText});
    const captured=JSON.stringify((await f.context()).source);
    assert.match(captured,mode==='rewrite'?/Вычитать перед отправкой/u:/Пломбы на контейнерах/u);
    assert.doesNotMatch(captured,/\*\*|@example\.test/);
  }
  const unchanged=await response<Issue>(await f.request(f.member,'/issues/'+issue.key),200);
  assert.match(unchanged.description,/Пломбы/u);
  assert.doesNotMatch(unchanged.description,/Согласованный черновик/u);
  assert.equal(new Set((await f.calls()).map(call=>call.body.messages[0]?.content)).size,6);
});

test('AI summary and definitions include visible context and suppress results after issue access changes in flight',async t=>{
  const f=await aiFixture(t,'slow');
  const issue=await f.create('Задержка на рампе',{description:'Согласовать ETA для машины'});
  await response(await f.request(f.member,'/issues/'+issue.key+'/comments','POST',{body:'Перенос на второй слот. '+('Проверить акт. '.repeat(90))}),201);
  const summary={feature:'summary',issueKey:issue.key,language:'ru'} as const;
  const term={feature:'definition',term:'ETA',issueKey:issue.key,language:'ru'} as const;
  const hidden=await f.submit(f.outsider,summary);
  const missing=await f.submit(f.outsider,{...summary,issueKey:'SHIP-937'});
  assert.equal(hidden.status,404);
  assert.deepEqual(await hidden.json(),await missing.json());
  await rejected(await f.submit(f.viewer,{...term,term:'Термин\nдругая строка'}),400,'INVALID_INPUT');
  const definition=(await f.settled(f.viewer,(await f.start(f.viewer,term)).id));
  assert.deepEqual(definition.output,{feature:'definition',text:draftText});
  const first=(await f.settled(f.viewer,(await f.start(f.viewer,summary)).id));
  assert.deepEqual(first.output,{feature:'summary',text:draftText});
  const captured=JSON.stringify((await f.context()).source);
  assert.match(captured,/Согласовать ETA.*Перенос на второй слот/u);
  assert.doesNotMatch(captured,/Оператор Гобеленов|Ведущий Карандашей|@example\.test/u);
  const levelId=await f.securityLevel();
  const pending=await f.start(f.viewer,summary);
  for (let attempt=0;(await f.calls()).length<3 && attempt<100;attempt++) await pause(25);
  assert.equal((await f.calls()).length,3);
  await f.restrict(issue,levelId);
  const outcome=await f.settled(f.viewer,pending.id);
  assert.equal(outcome.error,'AI_CONTEXT_CHANGED');
  assert.equal(outcome.output,null);
  assert.equal((await f.read(f.viewer,first.id)).output,null);
  assert.equal((await f.read(f.viewer,definition.id)).output,null);
});

test('Summary sends public comments and applies the role and internal audiences',async t=>{
  const f=await aiFixture(t);
  const issue=await f.create('График приёмки');
  const path='/issues/'+issue.key+'/comments';
  const add=(body:string,visibility:unknown)=>f.request(f.member,path,'POST',{body,visibility});
  await response(await add('Принять поставку во вторник',{type:'public'}),201);
  await response(await add('Закрытая ставка перевозчика',{type:'role',id:'member'}),201);
  await response(await add('Внутренняя записка склада',{type:'internal'}),201);
  const summary={feature:'summary',issueKey:issue.key} as const;
  assert.equal((await f.settled(f.viewer,(await f.start(f.viewer,summary)).id)).status,'succeeded');
  const viewerContext=JSON.stringify((await f.context()).source);
  assert.match(viewerContext,/Принять поставку во вторник/u);
  assert.doesNotMatch(viewerContext,/Закрытая ставка|Внутренняя записка/u);
  assert.equal((await f.settled(f.member,(await f.start(f.member,summary)).id)).status,'succeeded');
  assert.match(JSON.stringify((await f.context()).source),/Закрытая ставка.*Внутренняя записка/u);
});

test('a new comment and an edit to a visible comment preserve a running summary',async t=>{
  const f=await aiFixture(t,'slow');
  const issue=await f.create('Задержка на рампе');
  const path='/issues/'+issue.key+'/comments';
  const first=await response<IssueComment>(await f.request(f.member,path,'POST',{body:'Согласовать новый слот'}),201);
  const pending=await f.start(f.viewer,{feature:'summary',issueKey:issue.key});
  for (let attempt=0;(await f.calls()).length===0 && attempt<100;attempt++) await pause(25);
  assert.match(JSON.stringify((await f.context()).source),/Согласовать новый слот/u);
  await response(await f.request(f.member,path,'POST',{body:'ок'}),201);
  await response(await f.request(f.member,path+'/'+first.id,'PATCH',{version:first.version,body:'Слот согласован'}),200);
  assert.equal((await f.settled(f.viewer,pending.id)).status,'succeeded');
});

test('A context comment made internal hides both summaries and keeps both credits',async t=>{
  const f=await aiFixture(t,'slow');
  const issue=await f.create('Стоимость разгрузки за смену');
  const path='/issues/'+issue.key+'/comments';
  const comment=await response<IssueComment>(await f.request(f.member,path,'POST',{body:'Утверждена закрытая ставка'}),201);
  const summary={feature:'summary',issueKey:issue.key} as const;
  const first=await f.settled(f.viewer,(await f.start(f.viewer,summary)).id);
  assert.equal(first.status,'succeeded');
  const running=await f.start(f.viewer,summary);
  for (let attempt=0;(await f.calls()).length<2 && attempt<100;attempt++) await pause(25);
  assert.equal((await f.calls()).length,2);
  assert.match(JSON.stringify((await f.context()).source),/Утверждена закрытая ставка/u);
  await response(await f.request(f.member,path+'/'+comment.id,'PATCH',{
    version:comment.version,body:comment.body,visibility:{type:'internal'},
  }),200);
  const denied=await Promise.all([f.settled(f.viewer,running.id),f.read(f.viewer,first.id),f.read(f.viewer,first.id)]);
  for (const job of denied) {
    assert.equal(job.status,'failed');
    assert.equal(job.output,null);
    assert.equal(job.error,'AI_CONTEXT_CHANGED');
  }
  const {user}=await response<{user:{credits:number}}>(await f.request(f.viewer,'/ai/usage'),200);
  const {site}=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  assert.deepEqual([user.credits,site.credits],[2,2]);
});

test('Deleting a summary source during the provider call cannot reopen either one-credit budget',async t=>{
  const f=await aiFixture(t,'slow',1);
  const issue=await f.create('Сверка остатков на складе');
  const path='/issues/'+issue.key+'/comments';
  const comment=await response<IssueComment>(await f.request(f.member,path,'POST',{body:'Подтверждена приёмка 27 мест'}),201);
  const summary={feature:'summary',issueKey:issue.key} as const;
  const {id}=await f.start(f.member,summary);
  for (let attempt=0;(await f.calls()).length===0 && attempt<100;attempt++) await pause(25);
  assert.match(JSON.stringify((await f.context()).source),/Подтверждена приёмка 27 мест/u);
  await response(await f.request(f.member,path+'/'+comment.id,'DELETE'),204);
  assert.deepEqual(await f.settled(f.member,id),{id,feature:'summary',status:'failed',error:'AI_CONTEXT_CHANGED',output:null});
  const {user}=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  const {site}=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  assert.deepEqual([user.credits,site.credits],[1,1]);
  await rejected(await f.submit(f.member,summary),429,'AI_QUOTA_EXHAUSTED');
  await rejected(await f.submit(f.viewer,summary),429,'AI_QUOTA_EXHAUSTED');
  assert.equal((await f.calls()).length,1);
});

test('An answered draft keeps its credit when issue access is revoked in flight',async t=>{
  const f=await aiFixture(t,'slow',1);
  const issue=await f.create('Согласовать ведомость приёмки');
  const draft={feature:'description',issueKey:issue.key,mode:'draft'} as const;
  const level=await f.securityLevel();
  const {id}=await f.start(f.member,draft);
  for (let attempt=0;(await f.calls()).length===0 && attempt<100;attempt++) await pause(25);
  assert.equal((await f.calls()).length,1);
  await f.restrict(issue,level);
  assert.equal((await f.settled(f.member,id)).error,'AI_CONTEXT_CHANGED');
  const {user}=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  const {site}=await response<{site:{credits:number}}>(await f.request(f.admin,'/admin/ai/usage'),200);
  assert.deepEqual([user.credits,site.credits],[1,1]);
});

test('Deleting a summary source after reading the answer cannot replenish a one-credit budget',async t=>{
  const f=await aiFixture(t,'text',1);
  const issue=await f.create('Сверка остатков на складе');
  const path='/issues/'+issue.key+'/comments';
  const comment=await response<IssueComment>(await f.request(f.member,path,'POST',{body:'Подтверждена приёмка 27 мест'}),201);
  const summary={feature:'summary',issueKey:issue.key} as const;
  const {id}=await f.start(f.member,summary);
  assert.deepEqual((await f.settled(f.member,id)).output,{feature:'summary',text:draftText});
  await rejected(await f.submit(f.member,summary),429,'AI_QUOTA_EXHAUSTED');
  await response(await f.request(f.member,path+'/'+comment.id,'DELETE'),204);
  const hidden=await Promise.all([f.read(f.member,id),f.read(f.member,id)]);
  assert.ok(hidden.every(job=>job.error==='AI_CONTEXT_CHANGED' && job.output===null));
  await rejected(await f.submit(f.member,summary),429,'AI_QUOTA_EXHAUSTED');
  await rejected(await f.submit(f.viewer,summary),429,'AI_QUOTA_EXHAUSTED');
  assert.equal((await f.calls()).length,1);
});

test('Reading a paid answer in trash or after revocation leaves it intact for restored access',async t=>{
  const f=await aiFixture(t);
  const issue=await f.create('Оформить возврат поставщику');
  const {id}=await f.start(f.viewer,{feature:'summary',issueKey:issue.key});
  const paid=await f.settled(f.viewer,id);
  assert.ok(paid.output);
  const state=async()=>(await f.db.pool.query('SELECT xmin::text,status,charged FROM ai_jobs WHERE id=$1',[id])).rows[0];
  const stored=await state();
  await f.db.pool.query('UPDATE issues SET deleted_at=now() WHERE id=$1',[issue.id]);
  assert.equal((await f.read(f.viewer,id)).output,null);
  assert.deepEqual(await state(),stored);
  await f.db.pool.query('UPDATE issues SET deleted_at=NULL WHERE id=$1',[issue.id]);
  assert.deepEqual((await f.read(f.viewer,id)).output,paid.output);
  await f.restrict(issue,await f.securityLevel());
  assert.equal((await f.read(f.viewer,id)).output,null);
  assert.deepEqual(await state(),stored);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:null}),204);
  assert.deepEqual((await f.read(f.viewer,id)).output,paid.output);
  assert.equal((await f.calls()).length,1);
});

test('AI work breakdown enforces create permission and validates suggestions without creating tasks',async t=>{
  const f=await aiFixture(t);
  const issue=await f.create('Обновить контроль поступления');
  const request={feature:'breakdown',issueKey:issue.key,language:'ru'} as const;
  await rejected(await f.submit(f.viewer,request),403,'FORBIDDEN');
  await rejected(await f.submit(f.outsider,request),404,'NOT_FOUND');
  await rejected(await f.submit(f.member,{...request,issueKey:'?'}),400,'INVALID_INPUT');
  const output=(await f.settled(f.member,(await f.start(f.member,request)).id)).output;
  assert.deepEqual(output,{feature:'breakdown',items:[{title:'Проверить миграцию',description:'Сверить все поля'}]});
  assert.equal((await f.db.pool.query('SELECT FROM issues WHERE project_id=$1',[f.main.id])).rowCount,1);
  await f.configure('bad-breakdown-'+randomUUID(),2);
  const malformed=await f.settled(f.member,(await f.start(f.member,request)).id);
  assert.equal(malformed.error,'AI_INVALID_RESULT');
  assert.equal(malformed.output,null);
});

test('AI natural language conversion returns executable TQL and rejects SQL and invisible project references',async t=>{
  const f=await aiFixture(t);
  const issue=await f.create('Выдать пропуск для курьера');
  const privateProject=await f.project('PRIVATE');
  const request={feature:'tql',prompt:'Открытые задачи по времени обновления',language:'ru'} as const;
  await rejected(await f.submit(f.viewer,{...request,prompt:' '.repeat(50)}),400,'INVALID_INPUT');
  const result=await f.settled(f.viewer,(await f.start(f.viewer,request)).id);
  assert.deepEqual(result.output,{feature:'tql',query:'statusCategory = todo ORDER BY updated DESC'});
  const hits=await response<{items:{id:string}[]}>(await f.request(f.viewer,'/query/search?'+new URLSearchParams({
    q:result.output?.feature==='tql'?result.output.query:'',
  })),200);
  assert.deepEqual(hits.items.map(row=>row.id),[issue.id]);
  for (const [index,prefix] of ['bad-tql-','hidden-tql-'].entries()) {
    await f.configure(prefix+randomUUID(),index+2);
    const invalid=await f.settled(f.viewer,(await f.start(f.viewer,request)).id);
    assert.equal(invalid.error,'AI_INVALID_RESULT');
    assert.equal(invalid.output,null);
  }
  const admin=await f.settled(f.admin,(await f.start(f.admin,request)).id);
  assert.deepEqual(admin.output,{feature:'tql',query:'project = PRIVATE'});
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[privateProject.id,f.viewer.id]);
  const newlyVisible=await f.settled(f.viewer,(await f.start(f.viewer,request)).id);
  assert.deepEqual(newlyVisible.output,{feature:'tql',query:'project = PRIVATE'});
  await f.db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",[privateProject.id,f.viewer.id]);
  assert.equal((await f.read(f.viewer,newlyVisible.id)).output,null);
});

test('AI release notes use version details and visible fixes and hide missing and inaccessible versions alike',async t=>{
  const f=await aiFixture(t);
  const version=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/versions','POST',{
    name:'Складской контур — ноябрь',description:'Переход на резервный источник данных',
  }),201);
  const visible=await f.create('Ускорить сверку накладных',{extensions:{fixVersions:[version.id]}});
  const secret=await f.create('Отключение оборонительных сценариев',{extensions:{fixVersions:[version.id]}});
  const unrelated=await f.create('Регресс на более ранней ветви',{extensions:{affectedVersions:[version.id]}});
  const levelId=await f.securityLevel();
  await f.restrict(secret,levelId);
  const request={feature:'releaseNotes',projectId:f.main.id,versionId:version.id,language:'ru'} as const;
  await rejected(await f.submit(f.viewer,{...request,versionId:'invalid'}),400,'INVALID_INPUT');
  const hidden=await f.submit(f.outsider,request);
  const absent=await f.submit(f.viewer,{...request,versionId:randomUUID()});
  assert.equal(hidden.status,404);
  assert.equal(absent.status,404);
  assert.deepEqual(await hidden.json(),await absent.json());
  const notes=await f.settled(f.viewer,(await f.start(f.viewer,request)).id);
  assert.deepEqual(notes.output,{feature:'releaseNotes',text:draftText});
  const exported=JSON.stringify((await f.context()).source);
  assert.match(exported,/Складской контур.*Переход на резервный источник/u);
  assert.ok(exported.includes(visible.key));
  assert.ok(!exported.includes(secret.key) && !exported.includes(unrelated.key));
  await f.restrict(visible,levelId);
  assert.equal((await f.read(f.viewer,notes.id)).output,null);
});
