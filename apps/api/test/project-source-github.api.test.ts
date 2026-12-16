import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {readQueuedIssue} from '../src/modules/peer-sync/project-issue-reading';
import {SourceFailure} from '../src/modules/peer-sync/project-source';
import {connectGitHubProjectSource,githubProjectKey} from '../src/modules/peer-sync/providers/github-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {githubFixture,project,served,token} from './fixtures/project-source-github';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';

const docs='https://docs.github.com/en/rest/';
const start={page:null,watermark:null};
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const remote=await githubFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:remote.api,provider:'github',version:1,available:true,oauthPeerId:null};
  const source=await connectGitHubProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal);
  return {source,...remote};
}
const rejects=(promise:Promise<unknown>,reason:SourceFailure['reason'],wait?:number)=>
  assert.rejects(promise,error=>error instanceof SourceFailure && error.reason===reason && (wait===undefined || error.retryAfterMs===wait));

test(docs+'issues/issues and '+docs+'issues/sub-issues map a repository with its hierarchy, comments, labels, milestones, assignees and Projects fields',async t=>{
  const {source,state}=await setup(t);
  assert.deepEqual((await source.projects(null)).items,[project]);
  const environment=await source.environment!(project);
  assert.deepEqual(environment.types?.map(type=>[type.id,type.name,type.level]),[['epic','Epic','epic'],['issue','Issue','standard'],
    ['type-31','Feature','standard'],['type-32','Task','standard'],['sub-issue','Sub-issue','subtask']]);
  assert.deepEqual(environment.statuses?.map(status=>[status.id,status.category]),
    [['open','todo'],['closed','done'],['closed-not-planned','done'],['closed-duplicate','done']]);
  assert.deepEqual(environment.versions,[{id:'640',name:'Зимняя поставка',released:false,archived:false,description:'Склад к сезону',releaseDate:'2025-02-01'}]);
  assert.deepEqual(environment.fields,[
    {id:'PVTSSF_status',name:'Roadmap: Status',kind:'single',global:false,options:[{id:'f75ad846',name:'Todo'},{id:'47fc9ee4',name:'In review'}]},
    {id:'PVTF_estimate',name:'Roadmap: Estimate',kind:'number',global:false},
  ]);
  const context={projectKey:project.key,environment};
  const page=await source.issues(project,start,context);
  assert.equal(page.next,null);
  assert.equal(page.watermark,String(Date.parse(served)));
  const rows=page.items.map(row=>row.availability==='available'?[row.key,row.type.id,row.parent?.key??null,row.status.id]:[row.key,row.availability]);
  assert.deepEqual(rows,[['WAREHOUSE-1','epic',null,'open'],['WAREHOUSE-2','type-32','WAREHOUSE-1','open'],
    ['WAREHOUSE-3','sub-issue','WAREHOUSE-2','closed-not-planned'],['WAREHOUSE-5','issue',null,'closed']],'pull requests are not issues');
  const [epic,task]=page.items;
  assert.ok(epic?.availability==='available' && task?.availability==='available');
  assert.deepEqual(epic.assignee,{id:'5101',name:'stock-planner',active:true});
  assert.deepEqual(epic.participants?.map(person=>person.id),['5101','5101','5102']);
  assert.deepEqual([epic.labels,epic.priority,epic.attachments,epic.worklogs,epic.environment?.fixVersions],[['stock'],null,0,0,['640']]);
  assert.match(epic.description.text,/Принять паллеты/u);
  assert.ok(epic.description.document?.content.length);
  assert.equal(epic.description.pairText,'## План\n\n- [ ] Принять паллеты\n- [x] Нанять смену');
  assert.deepEqual(task.environment?.fields,{PVTSSF_status:{id:'47fc9ee4',name:'In review'},PVTF_estimate:3});
  assert.deepEqual(epic.environment?.fields,{PVTSSF_status:null,PVTF_estimate:null});
  assert.equal(task.comments,2);
  const comments=await source.details(project,task,'comment',null,context);
  assert.deepEqual(comments.items.map(c=>c.kind==='comment' && [c.id,c.author?.id,c.restricted,c.body.text]),
    [['7001','5102',false,'Пересчитали 12 паллет'],['7002','5101',false,'Нашли расхождение в ячейке C-14']]);
  assert.equal(comments.next,null);
  for (const kind of ['attachment','worklog'] as const) assert.deepEqual(await source.details(project,task,kind,null,context),{items:[],next:null});
  assert.deepEqual([...await source.hiddenDetailIds!(project,task,'comment',['7001','7999'])],['7999']);
  for (const id of ['4','99']) assert.equal((await readQueuedIssue(source,project,{id,key:'WAREHOUSE-'+id},context))?.availability,'unavailable');
  assert.deepEqual((await source.people(project,null)).items.map(person=>person.id),['5101','5102']);
  assert.deepEqual([...await source.cutoverIssueIds!(project)].sort(),['1','2','3','5']);
  const before=state.requests.length;
  const delta=await source.changes(project,{page:null,watermark:page.watermark},context);
  assert.deepEqual(delta.items,[]);
  assert.equal(state.requests.slice(before).find(r=>r.path.endsWith('/issues'))?.query.get('since'),
    new Date(Date.parse(served)-120_000).toISOString().replace('.000Z','Z'),'the next window repeats two minutes of the previous one');
});

test(docs+'using-the-rest-api/rate-limits-for-the-rest-api waits as GitHub asks and separates missing access',async t=>{
  const {source,state}=await setup(t);
  const reset=String(Date.parse(served)/1000+30);
  const cases:[NonNullable<typeof state.reply>,SourceFailure['reason'],number|undefined][]=[
    [{status:429,headers:{'retry-after':'17'}},'retry',17_000],
    [{status:403,headers:{'retry-after':'17'},body:{message:'You have exceeded a secondary rate limit.'}},'retry',17_000],
    [{status:403,headers:{'x-ratelimit-remaining':'0','x-ratelimit-reset':reset},body:{message:'API rate limit exceeded'}},'retry',30_000],
    [{status:403,body:{message:'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.'}},'retry',60_000],
    [{status:502,headers:{'retry-after':'5'}},'retry',5_000],
    [{status:401,body:{message:'Bad credentials'}},'authorization',undefined],
    [{status:403,body:{message:'Resource not accessible by personal access token'}},'unavailable',undefined],
    [{status:404,body:{message:'Not Found'}},'unavailable',undefined],
  ];
  for (const [reply,reason,wait] of cases) {
    state.reply=reply;
    await rejects(source.issues(project,start,{projectKey:project.key}),reason,wait);
  }
  state.reply=undefined;
  state.graphqlErrors=[{type:'RATE_LIMITED',message:'API rate limit already exceeded'}];
  await rejects(source.environment!(project),'retry');
  state.graphqlErrors=[{type:'INSUFFICIENT_SCOPES',message:'Your token has not been granted the required scopes'}];
  assert.deepEqual((await source.environment!(project)).fields,[],'Projects fields need a token that can read projects');
  state.hiddenRepository=true;
  await rejects(source.issues(project,start,{projectKey:project.key}),'unavailable');
  await rejects(source.attachment(project,{id:'2',key:'WAREHOUSE-2'},'1',10),'unavailable');
});

test(docs+'issues/issues#list-repository-issues keeps every issue when many share one second and issues move during the scan',async t=>{
  const {source,state}=await setup(t);
  const second=Date.parse('2025-01-17T10:00:00Z');
  const at=(ms:number)=>new Date(ms).toISOString().replace('.000Z','Z');
  state.drafts=Array.from({length:120},(_,index)=>({number:index+1,title:'Ячейка '+(index+1),body:null,
    updated:at(index<70?second:second+(index-69)*60_000)}));
  state.pageSize=10;
  state.afterPage=page=>{
    if (page!==1 || state.afterPage===undefined) return;
    state.afterPage=undefined;
    state.drafts.find(draft=>draft.number===3)!.updated=at(second+3*3600_000);
    state.drafts=state.drafts.filter(draft=>draft.number!==100);
  };
  const numbers=await source.cutoverIssueIds!(project);
  assert.deepEqual([...numbers].map(Number).sort((a,b)=>a-b),Array.from({length:120},(_,i)=>i+1).filter(n=>n!==100));
  const windows=state.requests.filter(r=>r.path.endsWith('/issues')).map(r=>r.query.get('since'));
  assert.ok(windows.every(since=>since===null || /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(since)));
  assert.ok(windows.includes(at(second-1000)),'the scan resumes one second before the last change it saw');
});

test(docs+'using-the-rest-api/best-practices-for-using-the-rest-api#follow-redirects keeps a renamed repository readable and writable',async t=>{
  const {source,state}=await setup(t);
  state.renamedTo='warehouse-2025';
  const environment=await source.environment!(project);
  const context={projectKey:project.key,environment};
  const page=await source.issues(project,start,context);
  assert.deepEqual(page.items.map(row=>row.availability==='available'?[row.key,row.type.id,row.parent?.key??null]:[row.key,row.availability]),
    [['WAREHOUSE-1','epic',null],['WAREHOUSE-2','type-32','WAREHOUSE-1'],['WAREHOUSE-3','sub-issue','WAREHOUSE-2'],['WAREHOUSE-5','issue',null]]);
  const task={id:'2',key:'WAREHOUSE-2'};
  assert.equal((await readQueuedIssue(source,project,task,context))?.availability,'available');
  assert.deepEqual((await source.details(project,task,'comment',null,context)).items.map(item=>item.id),['7001','7002']);
  assert.deepEqual([...await source.hiddenDetailIds!(project,task,'comment',['7001'])],[]);
  await source.checkWriteAccess!(project);
  await source.writeBack!(project,task,{title:'После переименования'});
  assert.deepEqual(state.writes.map(write=>write.path),['/repos/acme/warehouse-2025/issues/2']);
  assert.ok(!state.requests.some(request=>request.path.startsWith('/repos/acme/warehouse/')),'the old name is not requested again');
});

test('https://docs.github.com/en/graphql/guides/forming-calls-with-graphql partial GraphQL data keeps the readable Projects fields and values',async t=>{
  const {source,state}=await setup(t);
  state.closedProject=true;
  const environment=await source.environment!(project);
  assert.deepEqual(environment.fields?.map(field=>field.id),['PVTSSF_status','PVTF_estimate'],'one closed project does not hide the others');
  state.missingIssues=[1];
  const page=await source.issues(project,start,{projectKey:project.key,environment});
  const fields=new Map(page.items.map(row=>[row.key,row.availability==='available'?row.environment?.fields:undefined]));
  assert.deepEqual(fields.get('WAREHOUSE-2'),{PVTSSF_status:{id:'47fc9ee4',name:'In review'},PVTF_estimate:3});
  assert.equal(fields.get('WAREHOUSE-1'),undefined,'an issue GraphQL cannot resolve keeps its values');
});

test('GitHub without Projects access still transfers issues',async t=>{
  const {source,state}=await setup(t);
  state.graphqlErrors=[{type:'FORBIDDEN',message:'Resource not accessible by integration'}];
  const environment=await source.environment!(project);
  const page=await source.issues(project,start,{projectKey:project.key,environment});
  assert.equal(page.items.length,4);
  assert.ok(page.items.every(row=>row.availability==='available' && row.environment?.fields===undefined));
});

test('repository names become valid Taskcup project keys',()=>{
  assert.deepEqual(['warehouse','warehouse-api-v2','1c-sync','x','ёлка'].map(githubProjectKey),['WAREHOUSE','WAREHOUSEA','GH1CSYNC','XGH','GH']);
});
