import {confirmedMissing} from '../src/modules/peer-sync/project-audience';
import {readQueuedIssue} from '../src/modules/peer-sync/project-issue-reading';
import {canonicalJson} from '@taskcup/shared';
import {issueFixture} from './issues-fixture';
import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {text as readText} from 'node:stream/consumers';
import {randomUUID} from 'node:crypto';
import {PeerSyncStore,type Config,type SyncSite} from '../src/modules/peer-sync/sync-store';
import {JiraOAuth} from '../src/modules/peer-sync/jira-oauth';
import {connectJiraProjectSource} from '../src/modules/peer-sync/providers/jira-project';
import {SourceFailure,type ProjectSource} from '../src/modules/peer-sync/project-source';
import {withWebhookEnv} from './fixtures/webhooks';
import type {SourceEnvironment,SourceHistory} from '../src/modules/peer-sync/project-environment';
import {environmentResponse,environmentValues} from './fixtures/project-source-environment';
import {sourceIssue} from './fixtures/project-sync-pass';
import {RescanSource} from './fixtures/project-source-rescan';
import {created,issue,jiraProjectFixture,project,served,upload,publicIssue,publicFile} from './fixtures/project-source-jira';

const docs='https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-';
const start={watermark:null,page:null},context={projectKey:project.key};
async function setup(t:TestContext,extra?:(path:string)=>unknown) {
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const {base,state}=await jiraProjectFixture(t,extra);
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:base,provider:'jira-cloud',version:1,available:true,oauthPeerId:null};
  const config:Config={enabled:true,version:1,statuses:[],priorities:[],actorId:null,syncAttachments:true,syncComments:true,
    authentication:'token',authorization:'configured'};
  const source=await connectJiraProjectSource(local.app.get(PeerSyncStore),local.app.get(JiraOAuth),site,config,
    {kind:'token',token:'fixture-credential'},new AbortController().signal);
  return {source,state};
}

async function sourceContract(source:ProjectSource) {
  const projects=await source.projects(null);
  assert.deepEqual(projects.items,[project]);
  const first=await source.issues(project,start,context);
  assert.equal(first.items.length,1);
  assert.ok(first.next);
  const row=first.items[0]!;
  assert.equal(row.availability,'available');
  if (row.availability!=='available') throw Error('missing issue');
  assert.deepEqual([row.id,row.key,row.comments,row.attachments,row.worklogs],[issue.id,issue.key,2,1,1]);
  assert.deepEqual(row.creator??row.author,{id:'712020:archived',name:'Former warehouse planner',active:false});
  assert.equal(row.assignee,null);
  assert.equal(Date.parse(row.created),Date.parse(created));
  assert.equal(row.description.text,'');
  const second=await source.issues(project,{watermark:first.watermark,page:first.next},context);
  assert.deepEqual(second.items,[{id:'10016',key:'SHOP-16',availability:'restricted'}]);
  assert.equal(second.next,null);
  const delta=await source.changes(project,{watermark:second.watermark,page:null},context);
  assert.equal(delta.items[0]?.id,issue.id);
  const comments=await source.details(project,issue,'comment',null,context);
  assert.deepEqual(comments.items.map(c=>c.kind==='comment' && c.restricted),[false,true]);
  assert.deepEqual([...await confirmedMissing(source,project,issue,'comment',['10019','10020'],context)],['10020']);
  assert.deepEqual([...await confirmedMissing(source,project,issue,'worklog',['10002','98230'],context)],['98230']);
  const missing=await readQueuedIssue(source,project,{id:'98230',key:'SHOP-98230'},context);
  assert.equal(missing?.availability,'unavailable');
  const work=await source.details(project,issue,'worklog',null,context);
  assert.equal(work.items[0]?.kind==='worklog' && work.items[0].seconds,90);
  const file=await source.details(project,issue,'attachment',null,context);
  assert.equal(file.items[0]?.kind==='attachment' && file.items[0].size,5);
  assert.deepEqual((await source.people(project,null)).items,[row.creator??row.author]);
  assert.equal(await readText(await source.attachment(project,publicIssue,publicFile.id,5)),'cargo');
}

test(docs+'issue-search/ and '+docs+'projects/ implement the paged project source contract',async t=>{
  const {source,state}=await setup(t);
  await sourceContract(source);
  assert.equal(state.queries[1]?.get('nextPageToken'),'next/1');
  const delta=state.queries[2]?.get('jql')??'';
  const low=Number(/updated >= (\d+)/iu.exec(delta)?.[1]);
  assert.equal(low,Date.parse(served)-15*60_000,'use Jira clock and a 15 minute overlapping window');
  assert.deepEqual(state.cdnHeaders,[undefined]);
});

test(docs+'issue-attachments/ and https://developer.atlassian.com/cloud/jira/platform/rate-limiting/ keep partial blobs, retries and credentials separate',async t=>{
  const {source,state}=await setup(t);
  const first=await source.issues(project,start,context);
  const continuation={watermark:first.watermark,page:first.next};
  for (const [status,reason] of [[429,'retry'],[503,'retry'],[401,'authorization']] as const) {
    state.status=status;
    await assert.rejects(source.issues(project,continuation,context),e=>e instanceof SourceFailure && e.reason===reason &&
      (reason!=='retry'||e.retryAfterMs===17_000));
  }
  state.status=200;
  assert.equal((await source.issues(project,continuation,context)).items[0]?.key,'SHOP-16');
  await assert.rejects(async()=>readText(await source.attachment(project,publicIssue,publicFile.id,4)));
  state.cut=true;
  await assert.rejects(async()=>readText(await source.attachment(project,publicIssue,publicFile.id,5)));
  state.omitSecurity=true;
  const [untrusted]=(await source.issues(project,start,context)).items;
  assert.deepEqual(untrusted,{id:issue.id,key:issue.key,availability:'restricted',securityUnknown:true});
});

test('a provider without webhooks or ordered updates passes the same project source contract',async()=>{
  const author={id:'712020:archived',name:'Former warehouse planner',active:false};
  const description={text:'',warnings:[]},status={id:'1',name:'Open'},type={id:'10001',name:'Task'};
  const item={id:issue.id,key:issue.key,availability:'available' as const,title:'Пересчитать запас',created,updated:created,
    author,assignee:null,description,type,status,priority:null,parent:null,labels:['stock'],comments:2,attachments:1,worklogs:1,links:[]};
  const attribution={created,updated:created,author};
  const source=new RescanSource({project,issues:[item,{id:'10016',key:'SHOP-16',availability:'restricted'}],people:[author],
    details:new Map([[issue.id,[{...attribution,id:'10019',kind:'comment',restricted:false,body:description},
      {...attribution,id:'10020',kind:'comment',restricted:true,body:description},
      {...attribution,id:'10002',kind:'worklog',seconds:90,started:created,restricted:false,body:description},
      {...attribution,id:upload.id,kind:'attachment',name:'waybill.txt',mediaType:'text/plain',size:5}]]]),
    files:new Map([[publicIssue.id+':'+publicFile.id,Buffer.from('cargo')]])});
  await sourceContract(source);
  item.title='Quantity corrected after the first page';
  assert.deepEqual((await source.changes(project,start)).items,[item]);
});

test(docs+'issue-attachments/ prevents attachments of private comments from becoming public on the destination',async t=>{
  const {source,state}=await setup(t);
  const files=(await source.details(project,issue,'attachment',null,context)).items;
  assert.ok(files.every(f=>f.kind==='attachment' && f.restricted),'ambiguous attachment audience must be reported');
  await assert.rejects(async()=>readText(await source.attachment(project,issue,upload.id,5)),
    e=>e instanceof SourceFailure && e.reason==='restricted-attachment');
  assert.deepEqual(state.cdnHeaders,[]);
  state.restrictAfterDownload=true;
  await assert.rejects(async()=>readText(await source.attachment(project,publicIssue,publicFile.id,5)),
    e=>e instanceof SourceFailure && e.reason==='restricted-attachment');
  assert.deepEqual(state.cdnHeaders,[undefined]);
});

test(docs+'projects/ and https://developer.atlassian.com/cloud/jira/software/rest/api-group-board/ declare the same project environment as a second source',async t=>{
  const {source}=await setup(t);
  const model={types:[{id:'10001',name:'Task',level:'standard' as const}],statuses:[{id:'1',name:'Open',category:'todo' as const}],
    components:[],versions:[],sprints:[],fields:[]};
  const second=Object.assign(new RescanSource({project,issues:[],people:[],details:new Map(),files:new Map()}),{environment:async()=>model});
  for (const adapter of [source,second] as ProjectSource[]) {
    assert.ok(adapter.environment,'source must expose project settings');
    assert.deepEqual(await adapter.environment(project),model);
  }
});

test(docs+'projects/ checks both Jira catalogues on an empty issue delta',async t=>{
  const paths:string[]=[];
  let name='Task';
  const {source}=await setup(t,path=>{
    paths.push(path);
    if (path==='/rest/api/3/issuetype/project') return [{id:'10001',name,untranslatedName:name,hierarchyLevel:0,subtask:false}];
  });
  const current:SourceEnvironment={
    types:[{id:'10001',name,level:'standard'}],statuses:[{id:'1',name:'Open',category:'todo'}],
    components:[{id:'39',name:'Dispatch'}],
  };
  assert.ok(source.refreshEnvironmentOnEmptyDelta);
  assert.equal(await source.refreshEnvironmentOnEmptyDelta(project,current),undefined);
  name='Dispatch task';
  assert.deepEqual(await source.refreshEnvironmentOnEmptyDelta(project,current),
    {...current,types:[{id:'10001',name,level:'standard'}]});
  assert.deepEqual(paths.sort(),['/rest/api/3/issuetype/project','/rest/api/3/issuetype/project',
    `/rest/api/3/project/${project.id}/statuses`,`/rest/api/3/project/${project.id}/statuses`]);
});

test('Jira Cloud and a rescan-only provider expose equivalent populated environments, issue values and visible history',async t=>{
  const entry={...issue,fields:{...issue.fields,...environmentValues}};
  const {source}=await setup(t,path=>path==='/rest/api/3/search/jql'?{isLast:true,issues:[entry]}:environmentResponse(path,entry.fields));
  const environment:SourceEnvironment={
    statuses:[{id:'1',name:'Open',category:'todo'}],types:[{id:'10001',name:'Task',level:'standard'}],
    fields:[{id:'customfield_10012',name:'Dispatch bay',kind:'text',global:false},{id:'customfield_10013',name:'Vendor reference',kind:'text',global:false},
      {id:'customfield_10014',name:'Ordre',kind:'text',global:false,service:'rank'},{id:'customfield_10015',name:'Iteración',kind:'unknown',global:false,service:'sprint'}],
    versions:[{id:'45',name:'Winter shipment',released:true,archived:false}],components:[{id:'39',name:'Loading dock'}],
    sprints:[{id:'37',name:'Dock inventory',state:'future'}],
  };
  const values={fields:{customfield_10012:'Dock C',customfield_10013:null},fixVersions:['45'],affectedVersions:[],components:['39'],rank:'0|i00000:',sprints:['37']};
  const items:SourceHistory[]=[{id:'10082',issueId:issue.id,created:'2025-01-18T10:15:00.000Z',
    author:{id:'712020:archived',name:'Former warehouse planner',active:false},changes:[{field:'title',from:'Check manifest',to:'Count winter stock'}]}];
  const second=new RescanSource({project,environment,history:items,
    issues:[{...sourceIssue(15),id:issue.id,key:issue.key,environment:values}],people:[],details:new Map(),files:new Map()});
  for (const adapter of [second,source] as ProjectSource[]) {
    assert.ok(adapter.environment,'the provider must return its advertised catalogue');
    const env=await adapter.environment!(project);
    for (const kind of ['statuses','types','versions','components','sprints','fields'] as const)
      assert.deepEqual(env[kind]?.map(v=>[v.id,v.name]),environment[kind]?.map(v=>[v.id,v.name]));
    const page=await adapter.issues(project,start,{projectKey:project.key,environment:env});
    const row=page.items[0];
    assert.ok(row?.availability==='available');
    for (const [key,value] of Object.entries(values)) assert.equal(canonicalJson(row.environment?.[key as keyof typeof values]),canonicalJson(value));
    const history=await adapter.history!(project,[row],null,env);
    assert.deepEqual(history.items.map(h=>({...h,changes:h.changes.map(({field,from,to})=>({field,from,to}))})),items);
    assert.ok(adapter.capabilities.environment?.includes('history'));
  }
});

test(docs+'issue-security-schemes/ proves missing security only for an administered classic project without a scheme',async t=>{
  let style='classic',administer=true,schemes:unknown={startAt:0,total:0,isLast:true,values:[]};
  const {source,state}=await setup(t,path=>{
    if (path.endsWith('/project/10000')) return {...project,style};
    if (path.endsWith('/mypermissions')) return {permissions:{ADMINISTER:{havePermission:administer}}};
    if (path.endsWith('/issuesecurityschemes/project')) return schemes;
  });
  state.omitSecurity=true;
  const first=async()=>(await source.issues(project,start,context)).items[0]?.availability;
  assert.equal(await first(),'available');
  const firstPage=await source.issues(project,start,context);
  assert.equal((await source.issues(project,{watermark:firstPage.watermark,page:firstPage.next},context)).items[0]?.availability,'restricted');
  for (const fixture of [{style:'next-gen',administer:true,schemes},{style:'classic',administer:false,schemes},
    {style:'classic',administer:true,schemes:{startAt:0,total:0,isLast:false,values:[]}},
    {style:'classic',administer:true,schemes:{startAt:0,total:1,isLast:true,values:[{projectId:'10000',issueSecuritySchemeId:'1'}]}}]) {
    ({style,administer,schemes}=fixture);
    assert.equal(await first(),'restricted');
  }
  assert.equal(await source.requiresAccessConfirmation?.(project),true);
  const confirmed={...project,confirmedUnrestricted:true};
  const page=await source.issues(confirmed,start,context);
  assert.equal(page.items[0]?.availability,'available');
  assert.equal((await source.issues(confirmed,{watermark:page.watermark,page:page.next},context)).items[0]?.availability,'restricted');
});
