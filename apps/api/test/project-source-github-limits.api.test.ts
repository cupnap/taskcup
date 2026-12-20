import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {SourceFailure,type SourceCheckpoint,type SourceIssuePage} from '../src/modules/peer-sync/project-source';
import {connectGitHubProjectSource} from '../src/modules/peer-sync/providers/github-project';
import {PeerSyncStore,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {githubFixture,nodeLimit,project,requestedNodes,roadmap,token,type Board} from './fixtures/project-source-github';
import {issueField,issueFieldValue,withIssueFields} from './fixtures/project-sync-github';
import {withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';

const docs='https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api';
async function setup(t:TestContext) {
  withWebhookEnv(t);
  const local=await issueFixture(t),remote=await githubFixture(t);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:remote.api,provider:'github',version:1,available:true,oauthPeerId:null};
  return {...remote,source:await connectGitHubProjectSource(local.app.get(PeerSyncStore),site,{kind:'token',token},new AbortController().signal)};
}

const plan=(index:number):Board=>({id:'PVT_'+index,number:index+1,title:'Plan '+index,closed:false,public:false,fields:[{id:'PVTF_'+index,name:'Weight',dataType:'NUMBER'}]});
// Every issue is in more projects than one page of its items holds, so each needs a request of its own.
function crowded(state:Awaited<ReturnType<typeof setup>>['state'],issues:number,updated=(index:number)=>new Date(Date.parse('2025-01-17T10:00:00Z')+index*60_000)) {
  state.boards=Array.from({length:25},(_,index)=>plan(index));
  state.drafts=Array.from({length:issues},(_,index)=>({number:index+1,title:'Bay '+(index+1),body:null,updated:updated(index).toISOString().replace('.000Z','Z')}));
  state.items=Object.fromEntries(state.drafts.map(({number})=>[number,state.boards.map((board,index)=>
    ({id:'PVTI_'+number+'_'+index,values:[{number:number*100+index,field:{id:board.fields[0]!.id}}]}))]));
}

for (const [name,changes,second] of [['snapshot',false,false],['snapshot of one busy second',false,true],['window of changes',true,false]] as const)
  test(docs+' a '+name+' moves on when the limit is reached in the middle of a page',async t=>{
    const {source,state}=await setup(t);
    crowded(state,30,second?()=>new Date('2025-01-17T10:00:00Z'):undefined);
    if (second) state.pageSize=12;
    const environment=await source.environment!(project),context={projectKey:project.key,environment};
    let left=0,limited=0;
    state.answer=query=>query.includes('issue(number:$number)') && left--<=0?{errors:[{type:'RATE_LIMITED',message:'API rate limit exceeded'}]}:undefined;
    const read=new Map<string,number>();
    let cursor:SourceCheckpoint={page:null,watermark:changes?String(Date.parse('2025-01-17T09:00:00Z')):null};
    for (let turn=0;turn<40;turn++) {
      left=4;
      let page:SourceIssuePage;
      try {page=await (changes?source.changes(project,cursor,context):source.issues(project,cursor,context));}
      catch (error) {
        assert.ok(error instanceof SourceFailure && error.reason==='retry',String(error));
        limited++;
        continue;
      }
      for (const row of page.items) {
        assert.ok(row.availability==='available');
        assert.equal(row.environment?.fields?.PVTF_24,Number(row.id)*100+24);
        read.set(row.id,(read.get(row.id)??0)+1);
      }
      if (changes && page.next) assert.equal(page.watermark,cursor.watermark,'the window is not over');
      cursor={page:page.next,watermark:page.watermark};
      if (!page.next) break;
    }
    assert.equal(cursor.page,null,'the scan ends; it read '+[...read.keys()].join());
    assert.deepEqual([...read.keys()].map(Number).sort((a,b)=>a-b),Array.from({length:30},(_,index)=>index+1));
    assert.ok([...read.values()].every(times=>times===1),'no issue is read twice');
    assert.equal(limited,0,'every turn delivers what it read before the limit');
  });

test(docs+'#node-limit a page of issues asks for a small part of the nodes a call may request',async t=>{
  const {source,state}=await setup(t);
  crowded(state,50);
  const environment=await source.environment!(project);
  const page=await source.issues(project,{page:null,watermark:null},{projectKey:project.key,environment});
  assert.equal(page.items.length,50);
  const nodes=state.graphql.map(requestedNodes);
  assert.ok(Math.max(...nodes)>0 && Math.max(...nodes)<=nodeLimit/20,'the largest query asks for '+Math.max(...nodes)+' nodes');
  assert.equal(requestedNodes('query{a(first:100){nodes{b(first:50,after:$x){nodes{id}} c(first:2){nodes{id}}}} d(first:3){nodes{id}}}'),100+5000+200+3);
});

test(docs+'#resource-limitations a query GitHub finds too heavy is asked again for fewer issues',async t=>{
  const {source,state}=await setup(t);
  crowded(state,12);
  state.boards=state.boards.slice(0,1);
  for (const items of Object.values(state.items)) items.length=1;
  const environment=await source.environment!(project);
  const aliases=(query:string)=>[...query.matchAll(/i\d+:issue\(/gu)].length;
  state.answer=(query,variables,reply)=>aliases(query)>2
    ?{...reply(),errors:[{type:'RESOURCE_LIMITS_EXCEEDED',message:'Resource limits for this query exceeded.'}]}:undefined;
  const page=await source.issues(project,{page:null,watermark:null},{projectKey:project.key,environment});
  assert.deepEqual(page.items.map(row=>row.availability==='available' && row.environment?.fields?.PVTF_0),Array.from({length:12},(_,index)=>(index+1)*100));
});

test('https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/managing-issue-fields values closed after the catalogue was read stay on GitHub',async t=>{
  const {source,state}=await setup(t);
  withIssueFields({remote:{state}} as Parameters<typeof withIssueFields>[0]);
  state.visibility='PUBLIC';
  state.boards[0]!.public=true;
  state.boards.push({...roadmap(),id:'PVT_80',number:8,title:'Delivery',public:true,fields:[issueField('PVTF_gate','Gate','TEXT')]});
  state.items[2]!.push({id:'PVTI_80',values:[issueFieldValue('PVTF_gate','Text',{value:'North gate'})]});
  const context={projectKey:project.key,environment:await source.environment!(project)};
  const read=async()=>{
    const row=(await source.issues(project,{page:null,watermark:null},context)).items.find(item=>item.id==='2');
    assert.ok(row?.availability==='available');
    return row.environment!.fields!;
  };
  assert.deepEqual([(await read()).PVTF_note,(await read()).PVTF_gate],['Seal checked','North gate']);
  state.boards[0]!.fields.find(field=>field.id==='PVTF_note')!.issueField={visibility:'RESTRICTED'};
  state.boards[1]!.public=false;
  assert.deepEqual([(await read()).PVTF_note,(await read()).PVTF_gate,(await read()).PVTF_effort],[null,null,2.5]);
});

test('https://docs.github.com/en/graphql/guides/using-pagination-in-the-graphql-api an empty page with a cursor is not the last one',async t=>{
  const {source,state}=await setup(t);
  const environment=await source.environment!(project);
  state.answer=(query,variables,reply)=>{
    if (!query.includes('projectItems(')) return;
    const answer=reply() as {data:{repository:Record<string,unknown>}};
    const empty=(endCursor:string)=>({projectItems:{nodes:[],pageInfo:{hasNextPage:true,endCursor}}});
    if (!query.includes('issue(number:$number)'))
      return {data:{repository:{...answer.data.repository,...Object.fromEntries(Object.keys(answer.data.repository).filter(key=>/^i\d+$/u.test(key)).map(key=>[key,empty('first')]))}}};
    if (variables.after==='first') return {data:{repository:{...answer.data.repository,issue:empty('second')}}};
    variables.after=null;
    return reply();
  };
  const row=(await source.issues(project,{page:null,watermark:null},{projectKey:project.key,environment})).items.find(item=>item.id==='2');
  assert.ok(row?.availability==='available');
  assert.equal(row.environment?.fields?.PVTF_estimate,3);
});

const twoPlans=():Board[]=>[0,1].map(board=>({...roadmap(),id:'PVT_wide'+board,number:board+1,title:'Wide '+board,
  fields:Array.from({length:31},(_,field)=>({id:'PVTF_wide'+board+'_'+field,name:'Weight '+field,dataType:'NUMBER'}))}));
function wide(state:Awaited<ReturnType<typeof setup>>['state']) {
  state.drafts=[1,2].map(number=>({number,title:'Bay '+number,body:null,updated:'2025-01-17T10:0'+number+':00Z'}));
  state.boards=twoPlans();
  state.items={1:state.boards.map((board,index)=>({id:'PVTI_wide'+index,project:board.id,values:board.fields.map(field=>({field:{id:field.id},number:4}))}))};
}

for (const [name,answer] of [['the limit',{errors:[{type:'RATE_LIMITED',message:'API rate limit exceeded'}]}],['a server error',{status:502}]] as const)
  test(docs+' '+name+' inside one issue does not hold back the issues after it',async t=>{
    const {source,state}=await setup(t);
    wide(state);
    const context={projectKey:project.key,environment:await source.environment!(project)};
    let left=0;
    state.answer=query=>query.includes('node(') && query.includes('fieldValues(') && left--<=0?answer:undefined;
    const turn=(repeated:boolean)=>{
      left=1;
      return source.issues(project,{page:null,watermark:null},{...context,repeated});
    };
    await assert.rejects(turn(false),error=>error instanceof SourceFailure && error.reason==='retry','the source is first given time');
    const page=await turn(true);
    assert.deepEqual([page.items.map(issue=>issue.id),page.next],[['1','2'],null]);
    const [first]=page.items;
    assert.ok(first?.availability==='available');
    const {fields,unread,reread}=first.environment!;
    assert.equal(Object.keys(fields!).length,61,'what was read is transferred');
    assert.deepEqual([unread,reread],[['PVTF_wide1_30'],true]);
  });

test(docs+' an issue GitHub cannot answer about goes on without its project data, and its neighbours with theirs',async t=>{
  const {source,state}=await setup(t);
  crowded(state,12);
  state.boards=state.boards.slice(0,1);
  for (const items of Object.values(state.items)) items.length=1;
  const context={projectKey:project.key,environment:await source.environment!(project)};
  state.answer=query=>/issue\(number:7\)/u.test(query)?{status:502}:undefined;
  const read=new Map<string,unknown>();
  let cursor:SourceCheckpoint={page:null,watermark:null},repeated=false;
  for (let turn=0;turn<10;turn++) {
    try {
      const page=await source.issues(project,cursor,{...context,repeated});
      for (const row of page.items) read.set(row.id,row.availability==='available' && (row.environment?.reread?'unread':row.environment?.fields?.PVTF_0));
      cursor={page:page.next,watermark:page.watermark};
      repeated=false;
      if (!page.next) break;
    } catch (error) {
      assert.ok(error instanceof SourceFailure && error.reason==='retry',String(error));
      repeated=true;
    }
  }
  assert.deepEqual([...read],Array.from({length:12},(_,index)=>[String(index+1),index===6?'unread':(index+1)*100]));
});
