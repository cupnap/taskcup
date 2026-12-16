import {z} from 'zod';
import {SourceFailure,type ProjectSource,type SourceAttachmentBatch} from '../project-source';
import {PeerAuthenticationError,type JiraOAuth} from '../jira-oauth';
import {PeerTransport} from '../remote-transport';
import type {PeerSyncStore,StoredCredential,SyncSite,Config} from '../sync-store';
import {projectShape} from './jira-project-http';
import {count,invalid,nextOffset,offset,pageResponse,read} from './source-http';
import {jiraCutoverIssueIds,projectPeople,readProjectIssue,readProjectIssues,requiresJiraAccessConfirmation,searchIssues} from './jira-project-issues';
import {jiraHistory} from './jira-project-history';
import {jiraEnvironment,refreshJiraClassification} from './jira-project-environment';
import {publicComments,detailPage,hiddenDetailIds} from './jira-project-details';

import {beginJiraAttachments,jiraAttachmentBatch,readJiraAttachment} from './jira-project-attachments';

const pageSize=50;
export async function connectJiraProjectSource(store:PeerSyncStore,oauth:JiraOAuth,site:SyncSite,config:Config,
  credential:StoredCredential|undefined,signal:AbortSignal):Promise<ProjectSource> {
  if (site.provider!=='jira-cloud') throw new SourceFailure('unavailable');
  const transport=await PeerTransport.connect(store,oauth,site,config,credential,signal,async()=>{}).catch((e:unknown)=>{
    if (e instanceof PeerAuthenticationError) throw new SourceFailure('authorization');
    throw e;
  });
  return {
    resourceId:transport.cloudId,
    capabilities:{changes:'cursor',webhooks:false,writeBack:'pairs',issueParticipants:true,environment:['statuses','types','fields','versions','components','sprints','rank','history']},
    history:(project,issues,cursor,environment)=>jiraHistory(transport,project,issues,cursor,environment),
    environment:project=>jiraEnvironment(transport,project),
    refreshEnvironmentOnEmptyDelta:(project,current)=>refreshJiraClassification(transport,project,current),
    async projects(cursor) {
      const start=offset(cursor);
      const params=new URLSearchParams({startAt:String(start),maxResults:String(pageSize),orderBy:'key'});
      const data=read(z.object({startAt:count,isLast:z.boolean(),values:z.array(projectShape).max(pageSize)}),
        await pageResponse(transport,'/project/search?'+params));
      if (data.startAt!==start) throw invalid();
      return {items:data.values,next:nextOffset(start,data.values.length,!data.isLast)};
    },
    requiresAccessConfirmation:project=>requiresJiraAccessConfirmation(transport,project),
    issues:(project,cursor,context)=>searchIssues(transport,project,cursor,context,false),
    cutoverIssueIds:project=>jiraCutoverIssueIds(transport,project),
    readIssues:(project,issues,context)=>readProjectIssues(transport,project,issues,context),
    readIssue:(project,issue,context)=>readProjectIssue(transport,project,issue,context),
    changes:(project,cursor,context)=>searchIssues(transport,project,cursor,context,true),
    publicComments:ids=>publicComments(transport,ids),
    hiddenDetailIds:(project,issue,kind,ids)=>hiddenDetailIds(transport,project,issue,kind,ids),
    async details(project,issue,kind,cursor,context) {
      let attachmentBatch:SourceAttachmentBatch|undefined;
      const page=await detailPage(transport,project,issue,kind,cursor,context,inventory=>{
        attachmentBatch=jiraAttachmentBatch(transport,project,issue,inventory,context);
      });
      return {...page,...attachmentBatch&&{attachmentBatch}};
    },
    people:(project,cursor)=>projectPeople(transport,project,cursor),
    beginAttachments:(project,issue,context)=>beginJiraAttachments(transport,project,issue,context),
    attachment:(project,issue,id,maxBytes,onReference,context)=>readJiraAttachment(transport,project,issue,id,maxBytes,onReference,context),
  };
}
