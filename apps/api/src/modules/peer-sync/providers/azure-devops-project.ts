import type {ProjectSource} from '../project-source';
import type {PeerSyncStore,StoredCredential,SyncSite} from '../sync-store';
import {goneAzureFiles,readAzureAttachment,shownAzureFiles} from './azure-devops-attachments';
import {azureDetails,azureHiddenDetailIds} from './azure-devops-details';
import {azureEnvironment} from './azure-devops-environment';
import {AzureDevOpsClient} from './azure-devops-http';
import {azureProjects} from './azure-devops-projects';
import {azureWritableFields,writeAzureWorkItem} from './azure-devops-writeback';
import {readWorkItemIssue,readWorkItemIssues,searchWorkItems,workItemPeople} from './azure-devops-work-items';

// Azure DevOps keeps no per-item security levels: the token's own visibility defines what is read.
// Revisions exist, but the transfer does not replay them yet, so history is not offered.
export async function connectAzureDevOpsProjectSource(store:PeerSyncStore,site:SyncSite,credential:StoredCredential|undefined,
  signal:AbortSignal):Promise<ProjectSource> {
  const client=AzureDevOpsClient.connect(store,site,credential,signal);
  return {
    capabilities:{changes:'cursor',webhooks:false,writeBack:'source',writableFields:azureWritableFields,issueParticipants:true,
      environment:['statuses','types','fields','components','sprints']},
    accessUnmarked:async()=>true,
    projects:cursor=>azureProjects(client,cursor),
    environment:project=>azureEnvironment(client,project),
    issues:(project,cursor,context)=>searchWorkItems(client,project,cursor,context,false),
    changes:(project,cursor,context)=>searchWorkItems(client,project,cursor,context,true),
    readIssues:(project,issues,context)=>readWorkItemIssues(client,project,issues,context),
    readIssue:(project,issue,context)=>readWorkItemIssue(client,project,issue,context),
    writeBack:(project,issue,patch,revision)=>writeAzureWorkItem(client,project,issue,patch,revision),
    details:(project,issue,kind,cursor,context)=>azureDetails(client,project,issue,kind,cursor,context),
    hiddenDetailIds:(project,issue,kind,ids)=>azureHiddenDetailIds(client,project,issue,kind,ids),
    shownFiles:(project,issue,cursor)=>shownAzureFiles(client,project,issue,cursor),
    goneFiles:(project,issue,page,files)=>goneAzureFiles(client,project,issue,page,files),
    people:(project,cursor)=>workItemPeople(client,project,cursor),
    attachment:(project,issue,id,maxBytes,onReference)=>readAzureAttachment(client,project,issue,id,maxBytes,onReference),
  };
}
