import type {ProjectSource} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {previewRequests} from './clickup-budget';
import {ClickUpClient} from './clickup-http';
import {beginClickUpAttachments,clickUpDetails,readClickUpAttachment} from './clickup-details';
import {clickUpEnvironment} from './clickup-environment';
import {listedClickUpIssueIds,readClickUpTask,searchClickUpTasks} from './clickup-search';
import {clickUpPeople,clickUpProjects} from './clickup-spaces';
import {clickUpWritableFields,writeClickUpTask} from './clickup-writeback';

// ClickUp has no issue history API and no comment visibility levels, so neither capability is declared.
export async function connectClickUpProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  const client=ClickUpClient.connect(store,site,credential,signal);
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:clickUpWritableFields,
      environment:['statuses','types','fields','components'],issueDefinitions:true,costlyComments:true},
    limitPreview:()=>client.requests.limit(previewRequests),
    accessUnmarked:async()=>true,
    projects:cursor=>clickUpProjects(client,cursor),
    environment:project=>clickUpEnvironment(client,project),
    // Lists, statuses and fields are read with two requests per list; an empty delta keeps the stored catalogue.
    refreshEnvironmentOnEmptyDelta:async()=>undefined,
    issues:(project,cursor,context)=>searchClickUpTasks(client,project,cursor,context,false),
    changes:(project,cursor,context)=>searchClickUpTasks(client,project,cursor,context,true),
    cutoverIssueIds:(project,progress)=>listedClickUpIssueIds(client,project,progress),
    readIssue:(project,issue,context)=>readClickUpTask(client,project,issue,context),
    details:(project,issue,kind,cursor)=>clickUpDetails(client,project,issue,kind,cursor),
    people:(project,cursor)=>clickUpPeople(client,project,cursor),
    beginAttachments:(project,issue)=>beginClickUpAttachments(client,project,issue),
    attachment:(project,issue,id,maxBytes)=>readClickUpAttachment(client,project,issue,id,maxBytes),
    writeBack:(project,issue,patch)=>writeClickUpTask(client,project,issue,patch),
  };
}
