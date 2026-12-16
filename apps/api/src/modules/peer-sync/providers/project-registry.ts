import {Inject,Injectable} from '@nestjs/common';
import {ApiError} from '../../../core';
import {JiraOAuth} from '../jira-oauth';
import {PeerSyncStore,type Config,type StoredCredential,type SyncSite} from '../sync-store';
import type {ProjectSource} from '../project-source';
import {projectSourceKeys} from './project-keys';
import {connectJiraProjectSource} from './jira-project';
import {connectGitHubProjectSource} from './github-project';
import {connectTrelloProjectSource} from './trello-project';
import {connectAzureDevOpsProjectSource} from './azure-devops-project';
import {connectLinearProjectSource} from './linear-project';
import {connectYouTrackProjectSource} from './youtrack-project';
import {connectMondayProjectSource} from './monday-project';
import {connectRedmineProjectSource} from './redmine-project';
import {connectClickUpProjectSource} from './clickup-project';
import {connectGitLabProjectSource} from './gitlab-project';
import {connectAsanaProjectSource} from './asana-project';

type Factory=(site:SyncSite,config:Config,credential:StoredCredential|undefined,signal:AbortSignal)=>Promise<ProjectSource>;

@Injectable()
export class ProjectSourceRegistry {
  private readonly factories:Map<string,Factory>;
  constructor(@Inject(PeerSyncStore) store:PeerSyncStore,@Inject(JiraOAuth) oauth:JiraOAuth) {
    this.factories=new Map<string,Factory>([[projectSourceKeys[0],(site,config,credential,signal)=>connectJiraProjectSource(store,oauth,site,config,credential,signal)],
      ['github',(site,_config,credential,signal)=>connectGitHubProjectSource(store,site,credential,signal)],
      ['trello',(site,_config,credential,signal)=>connectTrelloProjectSource(store,site,credential,signal)],
      ['azure-devops',(site,_config,credential,signal)=>connectAzureDevOpsProjectSource(store,site,credential,signal)],
      ['linear',(site,_config,credential,signal)=>connectLinearProjectSource(store,site,credential,signal)],
      ['youtrack',(site,_config,credential,signal)=>connectYouTrackProjectSource(store,site,credential,signal)],
      ['monday',(site,_config,credential,signal)=>connectMondayProjectSource(store,site,credential,signal)],
      ['redmine',(site,_config,credential,signal)=>connectRedmineProjectSource(store,site,credential,signal)],
      ['clickup',(site,_config,credential,signal)=>connectClickUpProjectSource(store,site,credential,signal)],
      ['gitlab',(site,_config,credential,signal)=>connectGitLabProjectSource(store,site,credential,signal)],
      ['asana',(site,_config,credential,signal)=>connectAsanaProjectSource(store,site,credential,signal)]]);
  }
  connect(site:SyncSite,config:Config,credential:StoredCredential|undefined,signal:AbortSignal) {
    const create=this.factories.get(site.provider);
    if (!create) throw new ApiError(409,'PROJECT_SOURCE_UNSUPPORTED','This connection does not support project transfers');
    return create(site,config,credential,signal);
  }
}
