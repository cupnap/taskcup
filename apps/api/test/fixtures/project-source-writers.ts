import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import {JiraOAuth} from '../../src/modules/peer-sync/jira-oauth';
import type {ProjectSource,SourceProject} from '../../src/modules/peer-sync/project-source';
import type {projectSourceKeys} from '../../src/modules/peer-sync/providers/project-keys';
import {ProjectSourceRegistry} from '../../src/modules/peer-sync/providers/project-registry';
import {PeerSyncStore,type Config,type StoredCredential,type SyncSite} from '../../src/modules/peer-sync/sync-store';
import type {issueFixture} from '../issues-fixture';
import * as asana from './project-source-asana';
import * as azure from './project-source-azure-devops';
import * as clickup from './project-source-clickup';
import * as github from './project-source-github';
import * as gitlab from './project-source-gitlab';
import * as linear from './project-source-linear';
import * as monday from './project-source-monday';
import * as redmine from './project-source-redmine';
import * as trello from './project-source-trello';
import * as youtrack from './project-source-youtrack';

export type Served={base:string;project:SourceProject;credential:StoredCredential};
type Provider=(typeof projectSourceKeys)[number];

// Every source that takes Taskcup edits through its own connection, served in the form its provider documents.
export const writingSources:Record<Exclude<Provider,'jira-cloud'>,(t:TestContext)=>Promise<Served>>={
  async github(t) {
    const {api}=await github.githubFixture(t);
    return {base:api,project:github.project,credential:{kind:'token',token:github.token}};
  },
  async trello(t) {
    const {origin}=await trello.trelloFixture(t);
    return {base:origin,project:{id:trello.board.id,key:trello.boardKey,name:trello.board.name},
      credential:{kind:'token',token:trello.token,apiKey:trello.apiKey}};
  },
  async 'azure-devops'(t) {
    const {base}=await azure.azureDevOpsFixture(t);
    return {base,project:{id:azure.azureProject.id,key:'FF',name:azure.azureProject.name},credential:{kind:'token',token:azure.token}};
  },
  async linear(t) {
    await linear.linearFixture(t);
    return {base:'https://linear.app/acme',project:linear.team,credential:{kind:'token',token:linear.token}};
  },
  async youtrack(t) {
    const task=youtrack.youtrackIssue(2,{summary:'Пересчитать запас',tags:['stock'],fields:{state:youtrack.states.progress,
      type:youtrack.types.task,assignee:youtrack.people.oleg,estimate:90,dock:'Ворота 4',notes:'Только *ночью*',due:youtrack.day(20)}});
    const base=await youtrack.youtrackFixture(t,{issues:[task],comments:new Map(),workItems:new Map(),attachments:new Map(),files:new Map(),
      sprintIssues:[task.id],status:200,calls:[]});
    return {base,project:{id:youtrack.project.id,key:youtrack.project.shortName,name:youtrack.project.name},
      credential:{kind:'token',token:'perm:warehouse.reader'}};
  },
  async monday(t) {
    const {base}=await monday.mondayFixture(t);
    return {base,project:{id:monday.board.id,key:monday.boardKey,name:monday.board.name},credential:{kind:'token',token:'monday-fixture'}};
  },
  async redmine(t) {
    const {base,state}=await redmine.redmineFixture(t);
    state.admin=true;
    return {base,project:redmine.sourceProject,credential:{kind:'token',token:'fixture-key'}};
  },
  async clickup(t) {
    const {origin}=await clickup.clickUpFixture(t);
    return {base:origin,project:{id:clickup.remoteProject,key:'PRODUCT',name:'Product'},credential:{kind:'token',token:clickup.token}};
  },
  async gitlab(t) {
    const {base}=await gitlab.gitlabProjectFixture(t);
    return {base,project:gitlab.sourceProject,credential:{kind:'token',token:'gitlab-read-api'}};
  },
  async asana(t) {
    const {base}=await asana.asanaProjectFixture(t);
    return {base,project:asana.sourceProject,credential:{kind:'token',token:'fixture-token'}};
  },
};

export async function connectSource(local:Awaited<ReturnType<typeof issueFixture>>,provider:Provider,served:Served):Promise<ProjectSource> {
  const site:SyncSite={id:randomUUID(),projectId:local.main.id,baseUrl:served.base,provider,version:1,available:true,oauthPeerId:null};
  const config:Config={enabled:true,version:1,statuses:[],priorities:[],actorId:null,syncAttachments:true,syncComments:true,
    authentication:'token',authorization:'configured'};
  return new ProjectSourceRegistry(local.app.get(PeerSyncStore),local.app.get(JiraOAuth))
    .connect(site,config,served.credential,new AbortController().signal);
}
