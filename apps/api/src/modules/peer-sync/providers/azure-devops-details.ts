import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {azureVersions,type AzureDevOpsClient} from './azure-devops-http';
import {convertAzureHtml} from './azure-devops-html';
import {projectMember} from './azure-devops-issue';
import {identityRef,workItemFiles,workItemShape,type WorkItem} from './azure-devops-records';
import {count,invalid,read,timestamp} from './source-http';

const commentPage=200;
const numericId=z.string().regex(/^[1-9]\d{0,9}$/u);
// The reference defines "id" while its samples show "commentId": accept either when they agree.
const commentId=z.object({id:count.optional(),commentId:count.optional()})
  .refine(({id,commentId:legacy})=>(id??legacy)!==undefined && (id===undefined || legacy===undefined || id===legacy))
  .transform(({id,commentId:legacy})=>String(id??legacy));
const comment=z.object({text:z.string().optional(),renderedText:z.string().optional(),createdBy:identityRef.optional(),
  createdOnBehalfOf:identityRef.optional(),createdDate:timestamp,createdOnBehalfDate:timestamp.optional(),modifiedDate:timestamp.optional(),
  isDeleted:z.boolean().optional()});
const commentList=z.object({totalCount:count.optional(),comments:z.array(z.unknown()).max(commentPage),
  continuationToken:z.string().min(1).max(4096).nullish()});

export async function visibleWorkItem(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity):Promise<WorkItem> {
  const id=read(numericId,issue.id);
  const item=read(workItemShape,await client.json(client.url(project.id,'wit/workitems/'+id,{'$expand':'Relations'})));
  if (String(item.id)!==id || !projectMember(item,await client.projectName(project.id))) throw new SourceFailure('unavailable');
  return item;
}

async function knownMedia(context:SourceRenderContext,item:WorkItem) {
  const known=(await context.attachmentReferences?.([String(item.id)]))?.get(String(item.id));
  if (!known?.length) return;
  const files=workItemFiles(item).files;
  return new Map(known.filter(row=>files.has(row.file)).map(row=>[row.reference,row.localId]));
}

async function comments(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null,context:SourceRenderContext) {
  const params:Record<string,string>={'$top':String(commentPage),order:'asc','$expand':'renderedText'};
  if (cursor!==null) params.continuationToken=cursor;
  const path='wit/workItems/'+read(numericId,issue.id)+'/comments';
  const data=read(commentList,await client.json(client.url(project.id,path,params,azureVersions.comments),{hasCursor:cursor!==null}));
  // Read the work item after its comments: a move to another project in flight invalidates the page.
  const item=await visibleWorkItem(client,project,issue);
  const attachments=await knownMedia(context,item);
  const rendering={...context,baseUrl:client.base,...attachments && {attachments}};
  const next=data.continuationToken??null;
  if (next!==null && (next===cursor || !data.comments.length)) throw invalid();
  const parsed=parseRecords<SourceItem>(data.comments.filter(raw=>!comment.safeParse(raw).data?.isDeleted),raw=>{
    const row=read(comment,raw);
    const created=row.createdOnBehalfDate??row.createdDate;
    return {kind:'comment',id:read(commentId,raw),created,updated:row.modifiedDate??created,author:row.createdOnBehalfOf??row.createdBy??null,
      restricted:false,body:convertAzureHtml(row.renderedText??row.text,rendering)};
  });
  return {...parsed,next};
}

async function attachments(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity) {
  const {files,problems}=workItemFiles(await visibleWorkItem(client,project,issue));
  return {items:[...files.values()],problems,next:null};
}

export async function azureDetails(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null,context:SourceRenderContext):Promise<SourcePage<SourceItem>> {
  if (kind==='comment') return comments(client,project,issue,cursor,context);
  if (cursor!==null) throw new SourceFailure('invalid-cursor');
  if (kind==='attachment') return attachments(client,project,issue);
  // Azure DevOps has no worklogs.
  return {items:[],next:null};
}

export async function azureHiddenDetailIds(client:AzureDevOpsClient,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]) {
  if (kind==='worklog') return new Set(ids);
  const hidden=new Set<string>();
  const path='wit/workItems/'+read(numericId,issue.id)+'/comments/';
  for (const id of ids) {
    const raw=await client.optional(client.url(project.id,path+read(numericId,id),{},azureVersions.comments));
    if (raw===undefined || comment.safeParse(raw).data?.isDeleted===true) hidden.add(id);
  }
  if (hidden.size) await visibleWorkItem(client,project,issue);
  return hidden;
}
