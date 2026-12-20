import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import {JiraOAuth} from '../src/modules/peer-sync/jira-oauth';
import type {ProjectSource,SourceProject} from '../src/modules/peer-sync/project-source';
import {projectSourceKeys} from '../src/modules/peer-sync/providers/project-keys';
import {ProjectSourceRegistry} from '../src/modules/peer-sync/providers/project-registry';
import {PeerSyncStore,type Config,type StoredCredential,type SyncSite} from '../src/modules/peer-sync/sync-store';
import * as asana from './fixtures/project-source-asana';
import * as azure from './fixtures/project-source-azure-devops';
import * as clickup from './fixtures/project-source-clickup';
import {environmentResponse,environmentValues} from './fixtures/project-source-environment';
import * as github from './fixtures/project-source-github';
import * as gitlab from './fixtures/project-source-gitlab';
import * as jira from './fixtures/project-source-jira';
import * as linear from './fixtures/project-source-linear';
import * as monday from './fixtures/project-source-monday';
import {assertSameRecords} from './fixtures/project-source-parity';
import * as redmine from './fixtures/project-source-redmine';
import * as trello from './fixtures/project-source-trello';
import * as youtrack from './fixtures/project-source-youtrack';
import {jiraSite,passFixture} from './fixtures/project-sync-pass';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {issueFixture} from './issues-fixture';

// Each fixture answers in the form its provider documents, with a value in every custom field the project has.
type Served={base:string;project:SourceProject;credential:StoredCredential;
  // Removes the custom field values from the answers about issues, and nothing else.
  dropValues?:()=>void;
  // A field with a value, and the source after it is gone for the token. `kept`: the source has no closed fields.
  field:string;estimate?:true;close:()=>void;kept?:true};

type Provider=(typeof projectSourceKeys)[number];
const providers:Record<Provider,(t:TestContext)=>Promise<Served>>={
  async 'jira-cloud'(t) {
    const answered={...jira.issue,fields:{...jira.issue.fields,...environmentValues,customfield_10013:'ACME-7'} as Record<string,unknown>};
    let closed=false;
    const field='customfield_10012',environment=(path:string)=>{
      const reply=environmentResponse(path,answered.fields);
      if (!closed || path!=='/rest/api/3/field/search') return reply;
      const {values,...page}=reply as {values:{id:string}[]};
      return {...page,values:values.filter(row=>row.id!==field)};
    };
    const {base}=await jira.jiraProjectFixture(t,path=>path==='/rest/api/3/search/jql'?{isLast:true,issues:[answered]}:
      path==='/rest/api/3/issue/'+jira.issue.id?answered:environment(path));
    return {base,project:jira.project,credential:{kind:'token',token:'fixture-credential'},field,
      close:()=>{closed=true;Reflect.deleteProperty(answered.fields,field);}};
  },
  async github(t) {
    const {api,state}=await github.githubFixture(t);
    return {base:api,project:github.project,credential:{kind:'token',token:github.token},
      field:'PVTF_estimate',close:()=>{state.projectsDenied=true;}};
  },
  async trello(t) {
    const {origin,state}=await trello.trelloFixture(t);
    state.customFields=trello.fieldDefinitions();
    const card=state.cards[0]!;
    card.customFieldItems=trello.filledFields(card);
    return {base:origin,project:{id:trello.board.id,key:trello.boardKey,name:trello.board.name},
      credential:{kind:'token',token:trello.token,apiKey:trello.apiKey},dropValues:()=>{Reflect.deleteProperty(card,'customFieldItems');},
      field:trello.fieldIds.weight,kept:true,close:()=>{
        state.customFields=state.customFields.filter(field=>field.id!==trello.fieldIds.weight);
        card.customFieldItems=card.customFieldItems.filter(item=>item.idCustomField!==trello.fieldIds.weight);
      }};
  },
  async 'azure-devops'(t) {
    const {base,state}=await azure.azureDevOpsFixture(t);
    state.items[1]!.fields['Microsoft.VSTS.Scheduling.Effort']=5;
    return {base,project:{id:azure.azureProject.id,key:'FF',name:azure.azureProject.name},credential:{kind:'token',token:azure.token},
      field:'Custom.Customer',close:()=>{state.closedFields.add('Custom.Customer');}};
  },
  async linear(t) {
    const {state}=await linear.linearFixture(t);
    return {base:'https://linear.app/acme',project:linear.team,credential:{kind:'token',token:linear.token},
      field:'estimate',estimate:true,kept:true,close:()=>{
        state.estimation='notUsed';
        state.nodes.get('issue-1')!.updatedAt='2025-02-01T08:00:00.000Z';
      }};
  },
  async youtrack(t) {
    const task=youtrack.youtrackIssue(2,{summary:'Пересчитать запас',tags:['stock'],fields:{state:youtrack.states.progress,
      type:youtrack.types.task,assignee:youtrack.people.oleg,estimate:90,dock:'Ворота 4',notes:'Только *ночью*',due:youtrack.day(20)}});
    const unseenFields=new Set<string>();
    const base=await youtrack.youtrackFixture(t,{issues:[task],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
      sprintIssues:[task.id],status:200,calls:[],unseenFields});
    return {base,project:{id:youtrack.project.id,key:youtrack.project.shortName,name:youtrack.project.name},
      credential:{kind:'token',token:'perm:warehouse.reader'},field:'58-9',close:()=>{unseenFields.add('Dock');}};
  },
  async monday(t) {
    const {base,state}=await monday.mondayFixture(t);
    return {base,project:{id:monday.board.id,key:monday.boardKey,name:monday.board.name},credential:{kind:'token',token:'monday-fixture'},
      field:'text_mkx1',close:()=>{state.columns=state.columns.filter(column=>column.id!=='text_mkx1');state.closedValues=new Set(['text_mkx1']);}};
  },
  async redmine(t) {
    const {base,state}=await redmine.redmineFixture(t);
    state.edits.set(101,{start_date:'2025-01-20',estimated_hours:6.5});
    state.admin=true;
    return {base,project:redmine.sourceProject,credential:{kind:'token',token:'fixture-key'},field:'4',close:()=>{state.fieldVisible=false;}};
  },
  async clickup(t) {
    const {origin,state}=await clickup.clickUpFixture(t);
    return {base:origin,project:{id:clickup.remoteProject,key:'PRODUCT',name:'Product'},credential:{kind:'token',token:clickup.token},
      dropValues:()=>{for (const id of Object.values(clickup.ids)) state.edits.set(id,{custom_fields:undefined});},
      field:clickup.fieldIds.points,close:()=>{state.closedFields.add(clickup.fieldIds.points);state.updated=Date.now()-1000;}};
  },
  async gitlab(t) {
    const {base,state}=await gitlab.gitlabProjectFixture(t);
    return {base,project:gitlab.sourceProject,credential:{kind:'token',token:'gitlab-read-api'},
      field:'weight',estimate:true,close:()=>{for (const issue of state.issues) Reflect.deleteProperty(issue,'weight');}};
  },
  async asana(t) {
    const {base,state}=await asana.asanaProjectFixture(t);
    return {base,project:asana.sourceProject,credential:{kind:'token',token:'fixture-token'},
      dropValues:()=>{
        state.tasks=state.tasks.map(task=>({...task,custom_fields:undefined}));
        for (const [parent,tasks] of state.subtasks) state.subtasks.set(parent,tasks.map(task=>({...task,custom_fields:undefined})));
      },field:'1200000000000702',close:()=>{
        const open=(task:(typeof state.tasks)[number])=>({...task,custom_fields:(task.custom_fields as {gid:string}[]).filter(field=>field.gid!=='1200000000000702')});
        state.closedFields.add('1200000000000702');
        state.tasks=state.tasks.map(open);
        for (const [parent,tasks] of state.subtasks) state.subtasks.set(parent,tasks.map(open));
      }};
  },
};

async function connect(local:Awaited<ReturnType<typeof issueFixture>>,provider:Provider,served:Served):Promise<ProjectSource> {
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:served.base,provider,version:1,available:true,oauthPeerId:null};
  const config:Config={enabled:true,version:1,statuses:[],priorities:[],actorId:null,syncAttachments:true,syncComments:true,
    authentication:'token',authorization:'configured'};
  const registry=new ProjectSourceRegistry(local.app.get(PeerSyncStore),local.app.get(JiraOAuth));
  return registry.connect(site,config,served.credential,new AbortController().signal);
}

async function connected(t:TestContext,provider:Provider):Promise<Served & {source:ProjectSource}> {
  withWebhookEnv(t);
  const local=await issueFixture(t),served=await providers[provider](t);
  return {...served,source:await connect(local,provider,served)};
}

for (const provider of projectSourceKeys) {
  test(provider+' gives the same record in the scan and in a single read, with a value in every custom field of the project',async t=>{
    const {source,project}=await connected(t,provider);
    const {environment,issues}=await assertSameRecords(source,project);
    for (const kind of ['statuses','types','fields'] as const) assert.ok(environment[kind],provider+' leaves out '+kind);
    const brought=new Set(issues.flatMap(issue=>Object.entries(issue.environment?.fields??{}).flatMap(([id,value])=>value===null?[]:[id])));
    const expected=environment.fields!.filter(field=>field.readable!==false && !['sprint','rank','assignees'].includes(field.service??'')).map(field=>field.id);
    assert.deepEqual(expected.filter(id=>!brought.has(id)),[],'fields without a value in any issue');
  });
}

for (const provider of ['trello','clickup','asana'] as const) test(provider+' does not take an answer without custom field values for empty fields',async t=>{
  const {source,project,dropValues}=await connected(t,provider);
  const before=await assertSameRecords(source,project);
  dropValues!();
  const {issues}=await assertSameRecords(source,project);
  const known=new Set(before.issues.flatMap(issue=>Object.entries(issue.environment!.fields!).flatMap(([id,value])=>value===null?[]:[issue.id+':'+id])));
  assert.ok(known.size>0);
  for (const issue of issues) for (const [id,value] of Object.entries(issue.environment!.fields!))
    assert.ok(value!==null || !known.has(issue.id+':'+id),issue.key+' lost '+id+' without a word');
  assert.ok(issues.some(issue=>issue.environment!.unread?.length),'the report names no field');
});

for (const provider of projectSourceKeys) test(provider+': a field that is gone for the token in two readings leaves no value in Taskcup unless the source has no closed fields, and the report names it',async t=>{
  withWebhookEnv(t);
  const served=await providers[provider](t),{project,field,estimate,close,kept}=served;
  const f=await passFixture(t,local=>connect(local,provider,served),{...jiraSite,remoteProject:project.id});
  const {rows:[points]}=await f.db.pool.query<{id:string}>("INSERT INTO customfield_definitions(name,kind) VALUES('Story points','number') RETURNING id");
  await f.start(undefined,{confirmUnrestricted:true,...estimate&&{fields:{[field]:points!.id}}});
  await f.idle();
  const values=async()=>(await f.db.pool.query<{value:unknown}>(`SELECT v.value FROM customfield_values v
    JOIN peer_project_environment_refs r ON r.local_id=v.field_id AND r.kind='field' JOIN customfield_definitions d ON d.id=v.field_id JOIN issues i ON i.id=v.issue_id
    WHERE r.remote_id=$1 AND customfield_visible(d,i.project_id,i.type_id) ORDER BY v.value::text`,[field])).rows.map(row=>row.value);
  const reports=async()=>(await f.db.pool.query<{reason:string;warnings:string[]|null}>(
    'SELECT reason,warning_codes AS warnings FROM peer_project_reports WHERE remote_id=$1',['field:'+field])).rows;
  const transferred=await values();
  assert.ok(transferred.length>0,'the field was not transferred');
  assert.deepEqual(await reports(),[]);
  close();
  await f.wake();
  await f.idle();
  // A list without the field says nothing yet, unless the source names the field as closed; a later reading confirms it.
  if (!(await reports()).length) assert.deepEqual(await values(),transferred);
  await f.later();
  await f.wake();
  const reported=await until(async()=>{const rows=await reports();return rows.length?rows:undefined;},'the report does not name the field',20_000);
  await f.idle();
  assert.deepEqual(await values(),kept?transferred:[]);
  assert.deepEqual(reported,[{reason:kept?'kept-field':'unlisted-field',warnings:null}],'the report holds no value');
});
