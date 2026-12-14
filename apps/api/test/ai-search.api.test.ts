import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue,Page} from '@taskcup/shared';
import {registerAiSearchSource} from '../src/modules/ai';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';

type Hit={id:string;source:string;title:string;url:string;detail?:string};
type Fixture=Awaited<ReturnType<typeof issueFixture>>;
type Job={id:string;status:string;error:string|null;output:{feature:string;items:{id:string;key:string;title:string;similarity:number}[]}|null};
type Call={path:string;authenticated:boolean;body:{model:string;input:string[];truncate?:boolean}};

const fixtureUrl='http://ai-fixture:8058';
async function configure(f:Fixture,features:string[],id?:string) {
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features,monthlyUserCredits:10,monthlySiteCredits:100,
    provider:id?'openai':null,endpoint:id?fixtureUrl+'/'+id+'/v1':null,model:id?'taskcup-demo':null,
    embeddingModel:id?'taskcup-embed':null,apiKey:id?'test-taskcup-provider-secret':null,
  }),200);
}

async function create(f:Fixture,title:string,description='') {
  return response<Issue>(await f.request(f.admin,f.list,'POST',{title,description}),201);
}

async function hide(f:Fixture,issue:Issue) {
  const level=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Служебные материалы '+issue.key,principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
}

async function addRemote(f:Fixture,issue:Issue,title:string) {
  const link=await response<{id:string}>(await f.request(f.admin,'/issues/'+issue.key+'/remote-links','POST',{
    application:{name:'База знаний'},object:{title,url:'https://knowledge.example.test/docs/'+randomUUID(),
      summary:'Описание рабочего процесса'},
  }),201);
  return link.id;
}

async function addGit(f:Fixture,issues:readonly Issue[]) {
  const {rows:[repo]}=await f.db.pool.query<{id:string}>(`
    WITH connection AS (
      INSERT INTO vcs_connections(name,provider,base_url) VALUES('Складская платформа','gitlab','https://git.example.test') RETURNING id
    ) INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
      SELECT id,'12','Доставка','warehouse/delivery','https://git.example.test/warehouse/delivery' FROM connection RETURNING id`);
  await f.db.pool.query('INSERT INTO vcs_repository_projects(repository_id,project_id) VALUES($1,$2)',[repo!.id,f.main.id]);
  const ids:string[]=[];
  for (const [index,issue] of issues.entries()) {
    const {rows:[item]}=await f.db.pool.query<{id:string}>(`
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at,status)
      VALUES($1,'request',$2,$3,$4,clock_timestamp(),'open') RETURNING id`,
    [repo!.id,String(index),issue.title+' · ревью','https://git.example.test/warehouse/delivery/-/merge_requests/'+(index+1)]);
    await f.db.pool.query(`INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
      VALUES($1,$2,'request',$3)`,[issue.id,item!.id,f.main.id]);
    ids.push(item!.id);
  }
  return ids;
}

function lookup(f:Fixture,person:IssueTestUser,path:string,params:Record<string,string>) {
  return f.request(person,'/ai/'+path+'?'+new URLSearchParams(params));
}

test('unified search is credit-free, paged and ACL-trimmed across Taskcup, linked resources and Git',async t=>{
  const f=await issueFixture(t);
  await rejected(await lookup(f,f.viewer,'search',{text:'накладные'}),409,'AI_DISABLED');
  await configure(f,['search','relatedResources']);
  const open=await create(f,'Сверить накладные на складе','Обновились контрольные правила');
  const secret=await create(f,'Проверить накладные на закрытом складе');
  await hide(f,secret);
  const openDoc=await addRemote(f,open,'Накладные: правила сверки');
  const secretDoc=await addRemote(f,secret,'Накладные: внутренний регламент');
  const [openGit,secretGit]=await addGit(f,[open,secret]);
  const all={text:'накладные'};
  const viewerPage=await response<Page<Hit>>(await lookup(f,f.viewer,'search',{...all,limit:'1'}),200);
  assert.equal(viewerPage.items.length,1);
  assert.ok(viewerPage.nextCursor);
  const rest=await response<Page<Hit>>(await lookup(f,f.viewer,'search',{...all,cursor:viewerPage.nextCursor}),200);
  assert.equal(rest.nextCursor,null);
  const ids=[...viewerPage.items,...rest.items].map(x=>x.id).sort();
  assert.deepEqual(ids,[open.id,openDoc,openGit].sort());
  const admin=await response<Page<Hit>>(await lookup(f,f.admin,'search',all),200);
  assert.deepEqual(admin.items.map(x=>x.id).sort(),[...ids,secret.id,secretDoc,secretGit].sort());
  assert.deepEqual((await response<Page<Hit>>(await lookup(f,f.outsider,'search',all),200)).items,[]);
  assert.deepEqual((await response<Page<Hit>>(await lookup(f,f.viewer,'search',{...all,source:'git'}),200)).items.map(x=>x.id),[openGit]);
  const read=await response<{secret:string}>(await f.request(f.viewer,'/profile/tokens','POST',{name:'Поиск',scopes:['read']}),201);
  const withToken=await fetch(f.base+'/ai/search?'+new URLSearchParams({...all,source:'resource'}),{
    headers:{authorization:'Bearer '+read.secret},
  });
  assert.deepEqual((await response<Page<Hit>>(withToken,200)).items.map(x=>x.id),[openDoc]);
  const invalidQueries:Record<string,string>[]=[
    {text:'\u0000'},{text:''},{text:'я'.repeat(255)},{...all,source:'missing-source'},
    {...all,cursor:'garbage'},{text:'склад',cursor:viewerPage.nextCursor},
  ];
  for (const params of invalidQueries) await response(await lookup(f,f.viewer,'search',params),400);
  const usage=await response<{user:{credits:number}}>(await f.request(f.viewer,'/ai/usage'),200);
  assert.equal(usage.user.credits,0);
});

test('unified search finds older visible matches past the ordered candidate window',async t=>{
  const f=await issueFixture(t);
  await configure(f,['search']);
  const old=await create(f,'Калибровка рефрактометра');
  const hidden=await create(f,'Рефрактометр для закрытой лаборатории');
  await hide(f,hidden);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT i.project_id,n+10000,i.type_id,i.status_id,i.priority_id,'Сверить номер поставки '||n,i.author_id
    FROM issues i CROSS JOIN generate_series(1,2120) n WHERE i.id=$1`,[old.id]);
  const found=await response<Page<Hit>>(await lookup(f,f.viewer,'search',{text:'рефрактометр',source:'issue',limit:'1'}),200);
  assert.deepEqual(found.items.map(({id})=>id),[old.id]);
  assert.equal(found.nextCursor,null);
});

test('restricted search pages old matches including issues visible only to their author',async t=>{
  const f=await issueFixture(t);
  await configure(f,['search']);
  const publicIssue=await create(f,'Сверка оптического датчика');
  const other=await f.project('LOCKED');
  const ownIssue=await response<Issue>(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{
    title:'Калибровка оптического датчика',
  }),201);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,'author')
    WHERE action='issue.view' AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[other.id]);
  await f.db.pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT i.project_id,n+10000,i.type_id,i.status_id,i.priority_id,'Заявка на осмотр оптического датчика '||n,i.author_id
    FROM issues i CROSS JOIN generate_series(1,150) n WHERE i.id=$1`,[ownIssue.id]);
  await f.db.pool.query('UPDATE issues SET author_id=$2 WHERE id=$1',[ownIssue.id,f.viewer.id]);
  const params={text:'оптического датчика',source:'issue',limit:'1'};
  const first=await response<Page<Hit>>(await lookup(f,f.viewer,'search',params),200);
  assert.deepEqual(first.items.map(({id})=>id),[ownIssue.id]);
  assert.ok(first.nextCursor);
  const second=await response<Page<Hit>>(await lookup(f,f.viewer,'search',{...params,cursor:first.nextCursor}),200);
  assert.deepEqual(second.items.map(({id})=>id),[publicIssue.id]);
  assert.equal(second.nextCursor,null);
});

test('unified search obeys the guest directory when matching stored mention names',async t=>{
  const f=await issueFixture(t);
  await configure(f,['search']);
  const other=await f.project('WEST');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,f.outsider.id]);
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Вечерняя смена',description:{
    type:'doc',version:1,content:[{type:'paragraph',content:[
      {type:'text',text:'Пломба у '},{type:'mention',attrs:{id:f.outsider.id}},
    ]}],
  }}),201);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.member.id,f.main.id]);
  const hits=async (text:string)=>(await response<Page<Hit>>(await lookup(f,f.member,'search',{text,source:'issue'}),200)).items
    .map(({id})=>id);
  assert.deepEqual(await hits('Гобеленов'),[issue.id]);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)',[f.outsider.id,other.id]);
  assert.deepEqual(await hits('Гобеленов'),[]);
  assert.deepEqual(await hits('пломба'),[issue.id]);
});

test('related resources obey current issue and Git visibility and hide missing and restricted work identically',async t=>{
  const f=await issueFixture(t);
  await configure(f,['relatedResources']);
  const open=await create(f,'Сверить правила поставки по накладным');
  const peer=await create(f,'Согласовать правила поставки по накладным');
  const secret=await create(f,'Правила поставки: конфиденциальный процесс');
  await hide(f,secret);
  const peerDoc=await addRemote(f,peer,'Открытый регламент');
  await addRemote(f,secret,'Закрытый регламент');
  const [openGit]=await addGit(f,[open,secret]);
  const read=(issueKey:string)=>lookup(f,f.viewer,'resources',{issueKey});
  const results=await response<Page<Hit>>(await read(open.key),200);
  assert.deepEqual(results.items.map(x=>x.id).sort(),[peerDoc,openGit].sort());
  const hidden=await response(await read(secret.key),404);
  assert.deepEqual(await response(await read('SHIP-99999'),404),hidden);
  await response(await read('???'),400);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='vcs.view'");
  assert.deepEqual((await response<Page<Hit>>(await read(open.key),200)).items.map(x=>x.id),[peerDoc]);
  await f.db.pool.query('DELETE FROM issue_remote_links WHERE id=$1',[peerDoc]);
  assert.deepEqual((await response<Page<Hit>>(await read(open.key),200)).items,[]);
});

async function eventually<T>(read:()=>Promise<T>,done:(value:T)=>boolean) {
  const deadline=Date.now()+10_000;
  for (;;) {
    const value=await read();
    if (done(value)) return value;
    assert.ok(Date.now()<deadline,'The fixture did not reach the expected state');
    await delay(75);
  }
}

test('pgvector ranks visible candidates and only sends visible task text to embeddings',async t=>{
  const f=await issueFixture(t);
  const id=randomUUID();
  await configure(f,['similar'],id);
  const subject=await create(f,'Оформить поставку','поставка без задержек');
  const related=await create(f,'Согласовать поставку','поставка уточнена');
  const unrelated=await create(f,'Ревизия принтеров','Нет терминалов');
  const secret=await create(f,'Переговоры о поставке','поставка со скрытым тарифом «Север»');
  await hide(f,secret);
  const createJob=(issueKey:string)=>f.request(f.viewer,'/ai/jobs','POST',{feature:'similar',issueKey,language:'ru'});
  assert.deepEqual(await response(await createJob(secret.key),404),await response(await createJob('SHIP-99999'),404));
  await response(await createJob('не ключ'),400);
  const pending=await response<Job>(await createJob(subject.key),202);
  const job=await eventually(async()=>response<Job>(await f.request(f.viewer,'/ai/jobs/'+pending.id),200),
    result=>['succeeded','failed'].includes(result.status));
  assert.equal(job.status,'succeeded',JSON.stringify(job));
  assert.equal(job.output?.feature,'similar');
  assert.equal(job.output?.items[0]?.id,related.id);
  assert.ok(job.output?.items[0]?.similarity===1);
  assert.ok(job.output?.items.every(item=>item.id!==unrelated.id && item.id!==secret.id && item.id!==subject.id));
  const calls=await response<Call[]>(await fetch(fixtureUrl+'/'+id+'/calls'),200);
  assert.equal(calls.length,1);
  assert.equal(calls[0]!.path,'v1/embeddings');
  assert.ok(calls[0]!.body.input.some(input=>input.includes('поставка уточнена')));
  assert.ok(calls[0]!.body.input.every(input=>!input.includes('скрытым тарифом')));
  await hide(f,related);
  const rechecked=await response<Job>(await f.request(f.viewer,'/ai/jobs/'+pending.id),200);
  assert.equal(rechecked.status,'failed');
  assert.equal(rechecked.error,'AI_CONTEXT_CHANGED');
  assert.equal(rechecked.output,null);
});

test('changing candidate visibility during an embeddings request does not publish the stale recommendations',async t=>{
  const f=await issueFixture(t);
  const id='slow-'+randomUUID();
  await configure(f,['similar'],id);
  const issue=await create(f,'Обновить поставку','поставка в понедельник');
  const candidate=await create(f,'Уточнить поставку','поставка по новому маршруту');
  const pending=await response<Job>(await f.request(f.viewer,'/ai/jobs','POST',{feature:'similar',issueKey:issue.key}),202);
  await eventually(async()=>response<Call[]>(await fetch(fixtureUrl+'/'+id+'/calls'),200),calls=>calls.length>0);
  await hide(f,candidate);
  const result=await eventually(async()=>response<Job>(await f.request(f.viewer,'/ai/jobs/'+pending.id),200),
    job=>['succeeded','failed'].includes(job.status));
  assert.equal(result.status,'failed');
  assert.equal(result.error,'AI_CONTEXT_CHANGED');
  assert.equal(result.output,null);
});

test('a newly created unrelated issue preserves running duplicate suggestions',async t=>{
  const f=await issueFixture(t);
  const id='slow-'+randomUUID();
  await configure(f,['similar'],id);
  const existing=await create(f,'Согласовать поставку','поставка уточнена');
  const draft={projectId:f.main.id,title:'Новая поставка'};
  const pending=await response<Job>(await f.request(f.member,'/ai/jobs','POST',{feature:'similar',draft}),202);
  const sent=await eventually(async()=>response<Call[]>(await fetch(fixtureUrl+'/'+id+'/calls'),200),calls=>calls.length>0);
  assert.ok(sent[0]!.body.input.some(input=>input.includes(existing.title)));
  await create(f,'Ревизия принтеров','Инвентарный номер');
  const result=await eventually(async()=>response<Job>(await f.request(f.member,'/ai/jobs/'+pending.id),200),
    job=>['succeeded','failed'].includes(job.status));
  assert.equal(result.status,'succeeded');
  assert.deepEqual(result.output?.items.map(item=>item.id),[existing.id]);
});

test('Anthropic generation and a dedicated Ollama embedding endpoint use separate protocols and credits',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const generationId=randomUUID(),embeddingId=randomUUID();
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['definition','similar'],monthlyUserCredits:10,monthlySiteCredits:100,
    provider:'anthropic',endpoint:fixtureUrl+'/'+generationId+'/v1',model:'claude-fixture',
    apiKey:'secret-for-anthropic-credential',embeddingProvider:'ollama',embeddingEndpoint:fixtureUrl+'/'+embeddingId,
    embeddingModel:'nomic-embed-text',embeddingApiKey:'test-taskcup-provider-secret',
  }),200);
  const issue=await create(f,'Перепроверить поставку','поставка охлаждённых товаров');
  const recommend=async()=> {
    const pending=await response<Job>(await f.request(f.viewer,'/ai/jobs','POST',{feature:'similar',issueKey:issue.key}),202);
    return eventually(async()=>response<Job>(await f.request(f.viewer,'/ai/jobs/'+pending.id),200),
      result=>['succeeded','failed'].includes(result.status));
  };
  const empty=await recommend();
  assert.equal(empty.status,'succeeded',JSON.stringify(empty));
  assert.deepEqual(empty.output?.items,[]);
  const candidate=await create(f,'Согласовать поставку','поставка после проверки терминала');
  const job=await recommend();
  assert.equal(job.status,'succeeded',JSON.stringify(job));
  assert.deepEqual(job.output?.items.map(item=>item.id),[candidate.id]);
  const generationCalls=await response<Call[]>(await fetch(fixtureUrl+'/'+generationId+'/calls'),200);
  assert.deepEqual(generationCalls,[]);
  const embeddingCalls=await response<Call[]>(await fetch(fixtureUrl+'/'+embeddingId+'/calls'),200);
  assert.equal(embeddingCalls.length,1);
  assert.equal(embeddingCalls[0]!.path,'api/embed');
  assert.equal(embeddingCalls[0]!.authenticated,true);
  assert.equal(embeddingCalls[0]!.body.model,'nomic-embed-text');
  assert.equal(embeddingCalls[0]!.body.truncate,true);
  const usage=await response<{user:{credits:number;inputTokens:number;outputTokens:number;limit:number}}>(
    await f.request(f.viewer,'/ai/usage'),200);
  assert.deepEqual(usage.user,{credits:1,inputTokens:12,outputTokens:0,limit:10});
});

test('duplicate suggestions for a draft use its title and only visible issues',async t=>{
  const f=await issueFixture(t);
  const fixtureId=randomUUID();
  await configure(f,['similar'],fixtureId);
  const visible=await create(f,'Согласовать поставку','Поставка после проверки терминала');
  const hidden=await create(f,'Согласовать поставку со скрытым тарифом');
  await hide(f,hidden);
  const draft={projectId:f.main.id,title:'Согласовать поставку'};
  const request=(person:IssueTestUser,params:unknown)=>f.request(person,'/ai/jobs','POST',params);
  const other=await f.project('WEST');
  for (const projectId of [other.id,randomUUID()]) {
    await rejected(await request(f.member,{feature:'similar',draft:{...draft,projectId}}),404,'NOT_FOUND');
  }
  await rejected(await request(f.viewer,{feature:'similar',draft}),403,'FORBIDDEN');
  for (const params of [{feature:'similar',draft:{...draft,title:'   '}},{feature:'similar',draft,issueKey:visible.key}]) {
    await rejected(await request(f.member,params),400,'INVALID_INPUT');
  }
  const job=await response<Job>(await request(f.member,{feature:'similar',draft}),202);
  const done=await eventually(async()=>response<Job>(await f.request(f.member,'/ai/jobs/'+job.id),200),
    result=>['succeeded','failed'].includes(result.status));
  assert.equal(done.status,'succeeded',JSON.stringify(done));
  assert.deepEqual(done.output?.items.map(item=>item.id),[visible.id]);
  const calls=await response<Call[]>(await fetch(fixtureUrl+'/'+fixtureId+'/calls'),200);
  assert.ok(calls[0]?.body.input[0]?.startsWith(draft.title));
  assert.ok(calls[0]?.body.input.every(input=>!input.includes('скрытым тарифом')));
});

test('a registered source can decline a query without breaking pagination',async t=>{
  const f=await issueFixture(t);
  await configure(f,['search']);
  registerAiSearchSource({id:'unavailable-in-test',build:({bind})=>{
    bind('unused parameter');
    return undefined;
  }});
  const query={source:'unavailable-in-test',text:'поставки'};
  assert.deepEqual(await response<Page<Hit>>(await lookup(f,f.viewer,'search',query),200),
    {items:[],nextCursor:null});
  await rejected(await lookup(f,f.viewer,'search',{...query,cursor:'invalid'}),400,'INVALID_INPUT');
});
