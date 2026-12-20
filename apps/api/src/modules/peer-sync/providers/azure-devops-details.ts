import {parseRecords} from '../project-records';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {azureAttachments} from './azure-devops-attachments';
import {azureVersions,type AzureDevOpsClient} from './azure-devops-http';
import {commentPage,deletedComment,numericId,readComment} from './azure-devops-comments';
import {convertAzureHtml} from './azure-devops-html';
import {transferredMedia} from './azure-devops-images';
import {visibleWorkItem} from './azure-devops-issue';
import {read} from './source-http';

async function comments(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null,context:SourceRenderContext) {
  const {rows,next}=await commentPage(client,project,issue,cursor);
  // Read the work item after its comments: a move to another project in flight invalidates the page.
  await visibleWorkItem(client,project,issue);
  const attachments=await transferredMedia(context,issue.id);
  const rendering={...context,baseUrl:client.base,...attachments && {attachments}};
  const parsed=parseRecords<SourceItem>(rows,raw=>{
    const {html,...row}=readComment(raw);
    return {kind:'comment',...row,restricted:false,body:convertAzureHtml(html,rendering)};
  });
  return {...parsed,next};
}

// 1.3.0 passed over pictures in texts and links to other pages.
export const azureRevisedDetails:readonly SourceItem['kind'][]=['attachment'];

export async function azureDetails(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null,context:SourceRenderContext):Promise<SourcePage<SourceItem>> {
  if (kind==='comment') return comments(client,project,issue,cursor,context);
  if (kind==='attachment') return azureAttachments(client,project,issue,cursor);
  if (cursor!==null) throw new SourceFailure('invalid-cursor');
  // Azure DevOps has no worklogs.
  return {items:[],next:null};
}

export async function azureHiddenDetailIds(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]) {
  if (kind==='worklog') return new Set(ids);
  const hidden=new Set<string>();
  const path='wit/workItems/'+read(numericId,issue.id)+'/comments/';
  for (const id of ids) {
    const raw=await client.optional(client.url(project.id,path+read(numericId,id),{},azureVersions.comments));
    if (raw===undefined || deletedComment(raw)) hidden.add(id);
  }
  if (hidden.size) await visibleWorkItem(client,project,issue);
  return hidden;
}
