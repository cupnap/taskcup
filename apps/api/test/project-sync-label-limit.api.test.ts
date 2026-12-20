import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import type {ProjectSyncReportPage} from '@taskcup/shared';
import type {SourceIssue,SourceProject} from '../src/modules/peer-sync/project-source';
import type {Config,StoredCredential,SyncSite} from '../src/modules/peer-sync/sync-store';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {projectSourceKeys} from '../src/modules/peer-sync/providers/project-keys';
import {issueFixture,response} from './issues-fixture';
import * as asana from './fixtures/project-source-asana';
import * as azure from './fixtures/project-source-azure-devops';
import * as clickup from './fixtures/project-source-clickup';
import * as github from './fixtures/project-source-github';
import * as gitlab from './fixtures/project-source-gitlab';
import * as linear from './fixtures/project-source-linear';
import * as monday from './fixtures/project-source-monday';
import * as trello from './fixtures/project-source-trello';
import * as youtrack from './fixtures/project-source-youtrack';
import {origin,passFixture,PassSource,sourceIssue} from './fixtures/project-sync-pass';
import {until,withWebhookEnv} from './fixtures/webhooks';

const names=Array.from({length:32},(_,index)=>'aisle '+String(index+1).padStart(2,'0'));
// GitLab and Azure DevOps accept names far longer than the 64 characters of a Taskcup label.
const long='fragile goods that need a second person and a padded trolley on the north ramp';
const tagged=[long,...names];
type Tagged={baseUrl:string;project:SourceProject;credential:Partial<StoredCredential>;id:string};
type Provider=typeof projectSourceKeys[number];

// Jira keeps its own reading of labels, and Redmine issues have no tags in the REST API.
const untagged=new Set<Provider>(['jira-cloud','redmine']);
const sources:Partial<Record<Provider,(t:TestContext)=>Promise<Tagged>>>={
  async github(t) {
    const {api,state}=await github.githubFixture(t);
    const [draft]=state.drafts,[label]=draft!.labels!;
    draft!.labels=tagged.map(name=>({...label!,name}));
    return {baseUrl:api,project:github.project,credential:{token:github.token},id:String(draft!.number)};
  },
  async trello(t) {
    const {origin:baseUrl,state}=await trello.trelloFixture(t);
    const card=state.cards[0]!;
    card.labels=tagged.map((name,index)=>({id:String(index).padStart(24,'6'),idBoard:trello.board.id,name,color:'green'}));
    return {baseUrl,project:{id:trello.board.id,key:trello.boardKey,name:trello.board.name},credential:{token:trello.token,apiKey:trello.apiKey},id:card.id};
  },
  async 'azure-devops'(t) {
    const {base,state}=await azure.azureDevOpsFixture(t);
    state.items.find(item=>item.id===102)!.fields['System.Tags']=tagged.join('; ');
    return {baseUrl:base,project:{id:azure.azureProject.id,key:'FF',name:azure.azureProject.name},credential:{token:azure.token},id:'102'};
  },
  async linear(t) {
    const {state}=await linear.linearFixture(t);
    state.nodes.get('issue-1')!.labels=tagged;
    return {baseUrl:'https://linear.app/acme',project:linear.team,credential:{token:linear.token},id:'issue-1'};
  },
  async youtrack(t) {
    const issue=youtrack.youtrackIssue(1,{tags:tagged});
    const baseUrl=await youtrack.youtrackFixture(t,{issues:[issue],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
      sprintIssues:[],status:200,calls:[]});
    return {baseUrl,project:{id:youtrack.project.id,key:'WH',name:youtrack.project.name},credential:{token:'perm:warehouse.reader'},id:issue.id};
  },
  async monday(t) {
    const {base,state}=await monday.mondayFixture(t);
    state.pressTags=tagged;
    return {baseUrl:base,project:{id:monday.board.id,key:monday.boardKey,name:monday.board.name},credential:{token:'monday-fixture'},id:monday.ids.press};
  },
  async clickup(t) {
    const {origin:baseUrl,state}=await clickup.clickUpFixture(t);
    state.edits.set(clickup.ids.story,{tags:tagged.map(name=>({name,tag_fg:'#ffffff',tag_bg:'#7C4DFF',creator:183}))});
    return {baseUrl,project:{id:clickup.remoteProject,key:'PRODUCT',name:'Product'},credential:{token:clickup.token},id:clickup.ids.story};
  },
  async gitlab(t) {
    const {base,state}=await gitlab.gitlabProjectFixture(t);
    state.issues[0]!.labels=tagged;
    return {baseUrl:base,project:gitlab.sourceProject,credential:{token:'gitlab-read-api'},id:'501'};
  },
  async asana(t) {
    const {base,state}=await asana.asanaProjectFixture(t);
    asana.replaceTask(state,{...asana.count,tags:tagged.map((name,index)=>({gid:String(1300000000000000+index),resource_type:'tag',name}))});
    return {baseUrl:base,project:asana.sourceProject,credential:{token:'fixture-token'},id:asana.count.gid};
  },
};

test('every source keeps the labels Taskcup can store and names the ones it cannot',async t=>{
  withWebhookEnv(t);
  const local=await issueFixture(t);
  const registry=local.app.get(ProjectSourceRegistry);
  const config:Config={enabled:true,version:1,statuses:[],priorities:[],actorId:null,syncAttachments:true,syncComments:true,
    authentication:'token',authorization:'configured'};
  for (const provider of projectSourceKeys.filter(key=>!untagged.has(key))) await t.test(provider,async t=>{
    const prepare=sources[provider];
    assert.ok(prepare,'add a labelled record of '+provider+' to this test');
    const {baseUrl,project,credential,id}=await prepare(t);
    const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl,provider,version:1,available:true,oauthPeerId:null};
    const source=await registry.connect(site,config,{kind:'token',...credential} as StoredCredential,new AbortController().signal);
    let found:SourceIssue|undefined,page:string|null=null,watermark:string|null=null;
    do {
      const read=await source.issues(project,{page,watermark},{projectKey:project.key});
      found=read.items.find(item=>item.id===id);
      page=read.next;
      watermark=read.watermark;
    } while (!found && page!==null);
    assert.equal(found?.availability,'available');
    if (found?.availability!=='available') return;
    assert.equal(found.labels.length,30);
    assert.deepEqual([...found.labels].sort(),[long.slice(0,64).trim(),...names.slice(0,29)].sort());
    assert.deepEqual([...found.lostLabels??[]].sort(),[long,...names.slice(29)].sort());
  });
});

test('labels beyond the limit are listed in the transfer report until the source drops them',async t=>{
  const source=new PassSource(1);
  source.issue=number=>({...sourceIssue(number),labels:names.slice(0,30),lostLabels:names.slice(30)});
  const f=await passFixture(t,source);
  await f.start();
  await f.idle();
  const report=async()=>(await response<ProjectSyncReportPage>(await f.request(f.admin,f.path+'/report?remoteProject='+origin.id),200))
    .items.find(row=>row.reason==='label-limit');
  const lost=await report();
  assert.deepEqual([lost?.kind,lost?.issueKey,lost?.values],['issue','SHOP-1',names.slice(30)]);
  const csv=await (await f.request(f.admin,f.path+'/report.csv?remoteProject='+origin.id)).text();
  assert.match(csv.split('\r\n')[0]!,/,values$/u);
  assert.match(csv,/label-limit.*aisle 31; aisle 32/u);
  const card=await response<{labels:string[]}>(await f.request(f.admin,'/issues/SHOP-1'),200);
  assert.equal(card.labels.length,30);
  source.changeItems=[{...sourceIssue(1),labels:names.slice(0,30)}];
  await f.wake();
  await until(async()=>!await report() || undefined,'a trimmed label list must leave the report',20_000);
});

test('the preview counts issues that will lose labels',async t=>{
  const source=new PassSource(1);
  source.issue=number=>({...sourceIssue(number),labels:names.slice(0,30),lostLabels:names.slice(30)});
  const f=await passFixture(t,source);
  const preview=await response<{problems:{reason:string;count:number}[]}>(await f.request(f.admin,f.path+'/preview','POST',f.selection),200);
  assert.deepEqual(preview.problems.filter(row=>row.reason==='label-limit'),[{reason:'label-limit',count:1}]);
});
