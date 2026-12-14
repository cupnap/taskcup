import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {AiJob,Issue} from '@taskcup/shared';
import {ApiError} from '../src/core';
import {AiSearch} from '../src/modules/ai';
import {AiSemanticRetention} from '../src/modules/ai/semantic-index';
import {issueFixture,rejected,response,type IssueTestUser} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';

const fixtureUrl='http://ai-fixture:8058';

async function dataset(t:TestContext) {
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const fixture='slow-'+randomUUID();
  await response(await f.request(f.admin,'/admin/ai','PUT',{
    version:1,enabled:true,features:['semanticSearch'],monthlyUserCredits:20,monthlySiteCredits:100,
    provider:null,endpoint:null,model:null,embeddingModel:'taskcup-embed',
    embeddingProvider:'openai',embeddingEndpoint:fixtureUrl+'/'+fixture+'/v1',embeddingApiKey:'test-taskcup-provider-secret',
  }),200);
  const create=async (title:string,description:string)=>response<Issue>(await f.request(f.admin,f.list,'POST',{title,description}),201);
  const issue=await create('Сверить комплектовочные ведомости','Согласовать время разгрузки');
  const other=await create('Учесть особые цены','Служебный тариф ночной смены');
  const {id:levelId}=await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только руководители смены',principals:['role:admin'],
  }),201);
  const hide=async (item:Issue)=>response(await f.request(f.admin,'/issues/'+item.key+'/security','PUT',{levelId}),204);
  await hide(other);
  const link=async (item:Issue,title:string)=>response<{id:string}>(await f.request(f.admin,'/issues/'+item.key+'/remote-links','POST',{
    application:{name:'Складской справочник'},
    object:{title,url:'https://knowledge.example.test/handbook/'+randomUUID(),summary:'Порядок оформления'},
  }),201);
  const resource=await link(issue,'Работа со складской документацией');
  await link(other,'Внутренний документ смены');
  const {rows:[git]}=await f.db.pool.query<{id:string}>(`WITH connection AS (
      INSERT INTO vcs_connections(name,provider,base_url) VALUES('Складская платформа','gitlab','https://git.example.test') RETURNING id
    ), repository AS (
      INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
      SELECT id,'12','Доставка','warehouse/delivery','https://git.example.test/warehouse/delivery' FROM connection RETURNING id
    ), mapping AS (
      INSERT INTO vcs_repository_projects(repository_id,project_id) SELECT id,$1 FROM repository
    ), item AS (
      INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at,status)
      SELECT id,'request','13','Уточнить планирование транспорта','https://git.example.test/warehouse/delivery/-/merge_requests/13',now(),'open'
      FROM repository RETURNING id
    ) INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
      SELECT $2,id,'request',$1 FROM item RETURNING item_id AS id`,[f.main.id,issue.id]);
  const start=(actor:IssueTestUser,input:unknown)=>f.request(actor,'/ai/jobs','POST',input);
  const read=async (actor:IssueTestUser,id:string)=>response<AiJob>(await f.request(actor,'/ai/jobs/'+id),200);
  const settled=async (read:()=>Promise<AiJob>)=>{
    for (let i=0;i<200;i++) {
      const job=await read();
      if (job.status==='succeeded' || job.status==='failed') return job;
      await delay(60);
    }
    assert.fail('Semantic search did not settle');
  };
  const calls=async ()=>response<{path:string;body:{input:string[]}}[]>(await fetch(fixtureUrl+'/'+fixture+'/calls'),200);
  return {...f,issue,other,resource,git:git!,hide,start,read,settled,calls};
}

test('Semantic search ranks visible issue, Git and web-link metadata and rechecks ACL when links disappear',async t=>{
  const f=await dataset(t);
  const input={feature:'semanticSearch',text:'Помогите наладить логистику',language:'ru'};
  const pending=await response<AiJob>(await f.start(f.viewer,input),202);
  const done=await f.settled(()=>f.read(f.viewer,pending.id));
  assert.equal(done.status,'succeeded',JSON.stringify(done));
  assert.equal(done.output?.feature,'semanticSearch');
  assert.deepEqual(done.output.items.map(item=>item.id).sort(),[f.issue.id,f.resource.id,f.git.id].sort());
  assert.ok(done.output.items.every(item=>item.similarity>0.9));
  const [record]=await f.calls();
  assert.match(record!.path,/embeddings$/);
  const incoming=record!.body.input.join('\n');
  assert.match(incoming,/Согласовать время разгрузки/);
  assert.match(incoming,/Работа со складской документацией/);
  assert.doesNotMatch(incoming,/тариф ночной смены|Внутренний документ|https?:\/\//);
  const usage=async (actor:IssueTestUser)=>response<{user:{credits:number}}>(await f.request(actor,'/ai/usage'),200);
  assert.equal((await usage(f.viewer)).user.credits,1);
  await f.db.pool.query('DELETE FROM vcs_repository_projects WHERE project_id=$1',[f.main.id]);
  assert.equal((await f.read(f.viewer,pending.id)).error,'AI_CONTEXT_CHANGED');
  const empty=await response<AiJob>(await f.start(f.outsider,input),202);
  const noResults=await f.settled(()=>f.read(f.outsider,empty.id));
  assert.deepEqual(noResults.output,{feature:'semanticSearch',items:[]});
  assert.equal((await f.calls()).length,1);
  assert.equal((await usage(f.outsider)).user.credits,0);
  await rejected(await f.start(f.viewer,{...input,source:'invalid-source'}),400,'INVALID_INPUT');
});

test('MCP semantic search is scoped to the credential and discards a response when project policy changes in flight',async t=>{
  const f=await dataset(t);
  const viewer=await issueToolClient(f,f.viewer,['read']);
  const member=await issueToolClient(f,f.member,['read']);
  const submitted=await viewer<AiJob>('searchTaskcupSemantically',{text:'Складская логистика',source:'issue'});
  const hidden=await member('getTaskcupSemanticSearch',{jobId:submitted.id},false);
  const missing=await member('getTaskcupSemanticSearch',{jobId:randomUUID()},false);
  assert.deepEqual(hidden,missing);
  assert.equal((await viewer<{status:number}>('getTaskcupSemanticSearch',{jobId:'мусор'},false)).status,400);
  for (let i=0;i<200 && !(await f.calls()).length;i++) await delay(50);
  assert.equal((await f.calls()).length,1);
  const policy=await response<{version:number}>(await f.request(f.admin,'/admin/policies'),200);
  await response(await f.request(f.admin,'/admin/policies','PUT',{...policy,dataRules:[{
    name:'Документы транспортного отдела',blocks:['mcp'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[],
  }]}),200);
  const settled=await f.settled(()=>viewer<AiJob>('getTaskcupSemanticSearch',{jobId:submitted.id}));
  assert.equal(settled.error,'AI_CONTEXT_CHANGED');
  assert.equal(settled.output,null);
});

test('Chat searches a question for indexed source terms and verifies the resulting references against the current ACL',async t=>{
  const f=await dataset(t);
  const search=f.app.get(AiSearch);
  const actor={id:f.viewer.id,sysadmin:false,sessionId:''};
  const question='Где у нас лежат правила оформления складской документации?';
  const sources=await search.context(actor,question,f.db.pool);
  assert.ok(sources.some(source=>source.id===f.resource.id),JSON.stringify(sources));
  assert.ok(!sources.some(source=>source.id===f.other.id));
  const tied=await search.context(actor,'Расскажи про '+f.issue.key.toLowerCase(),f.db.pool);
  assert.ok(tied.some(source=>source.id===f.git.id));
  await search.verifyContext(actor,sources,f.db.pool);
  await f.hide(f.issue);
  await assert.rejects(search.verifyContext(actor,sources,f.db.pool),error=>{
    if (!(error instanceof ApiError)) return false;
    assert.deepEqual(error.getResponse(),{error:{code:'AI_CONTEXT_CHANGED',message:'AI context is unavailable',details:undefined}});
    return true;
  });
});

test('Semantic search reuses an older indexed document without a lexical match, then drops it after its ACL changes',async t=>{
  const f=await dataset(t);
  const lookup=async (text:string)=>{
    const pending=await response<AiJob>(await f.start(f.viewer,{feature:'semanticSearch',text,source:'issue'}),202);
    const job=await f.settled(()=>f.read(f.viewer,pending.id));
    assert.equal(job.output?.feature,'semanticSearch',JSON.stringify(job));
    return job.output.items;
  };
  assert.ok((await lookup(f.issue.key)).some(item=>item.id===f.issue.id));
  await f.db.pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
    SELECT i.project_id,n+1000,i.type_id,i.status_id,i.priority_id,'Новая поставка партии '||n,i.author_id
    FROM issues i CROSS JOIN generate_series(1,32) n WHERE i.id=$1`,[f.issue.id]);
  const query='Документооборот перевозчика';
  assert.ok((await lookup(query)).some(item=>item.id===f.issue.id));
  const secondRequest=(await f.calls())[1]!.body.input;
  assert.ok(!secondRequest.some(text=>text.includes(f.issue.title)),'Indexed documents should reuse their embeddings');
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',{title:'Поставка по новой заявке'}),200);
  assert.ok(!(await lookup(query)).some(item=>item.id===f.issue.id),'Stale content should be filtered before reranking');
  await response(await f.request(f.admin,'/issues/'+f.issue.key,'PATCH',{title:f.issue.title}),200);
  await f.hide(f.issue);
  assert.ok(!(await lookup(query)).some(item=>item.id===f.issue.id));
  await f.db.pool.query("UPDATE ai_source_embeddings SET expires_at=statement_timestamp()-interval '1 second' WHERE source='issue' AND source_id=$1",[f.issue.id]);
  assert.equal(await f.app.get(AiSemanticRetention).purge(),1);
  assert.equal((await f.db.pool.query('SELECT FROM ai_source_embeddings WHERE source_id=$1',[f.issue.id])).rowCount,0);
});

test('Semantic search refreshes cached vectors when an embedding model changes dimension',async t=>{
  const f=await dataset(t);
  const lookup=async ()=>{
    const pending=await response<AiJob>(await f.start(f.viewer,{
      feature:'semanticSearch',text:f.issue.key,source:'issue',
    }),202);
    const done=await f.settled(()=>f.read(f.viewer,pending.id));
    assert.equal(done.output?.feature,'semanticSearch',JSON.stringify(done));
    return done.output.items;
  };
  assert.ok((await lookup()).some(item=>item.id===f.issue.id));
  await f.db.pool.query("UPDATE ai_source_embeddings SET embedding='[0,1]' WHERE source_id=$1",[f.issue.id]);
  assert.ok((await lookup()).some(item=>item.id===f.issue.id));
  const {rows:[cache]}=await f.db.pool.query<{dims:number}>(
    'SELECT vector_dims(embedding) AS dims FROM ai_source_embeddings WHERE source_id=$1',[f.issue.id]);
  assert.equal(cache?.dims,3);
});
