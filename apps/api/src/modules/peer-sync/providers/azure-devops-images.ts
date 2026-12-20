import {SourceFailure,type RecordProblem,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import {rejectedRecord} from '../project-reports';
import {commentPage,deletedComment,numericId,readComment,renderedComment} from './azure-devops-comments';
import {azureAttachmentId,azureHtmlImages} from './azure-devops-html';
import {workItemPictures} from './azure-devops-text';
import {azureVersions,type AzureDevOpsClient} from './azure-devops-http';
import {mediaType,type AzureFile,type WorkItem} from './azure-devops-records';
import {recordBudgetMs} from './record-budget';
import {read} from './source-http';
import {pauseLeft} from './source-pause';

// A picture pasted into a text is uploaded as an attachment, but the work item gets no AttachedFile relation for it:
// only the text knows the file. https://learn.microsoft.com/en-us/rest/api/azure/devops/wit/attachments/create
export type ShownImage={id:string;name:string;created:string;author:SourcePerson|null};
const parallel=5;

const decoded=(value:string)=>{
  try {return decodeURIComponent(value);}
  catch {return value;}
};

// The address names the organization or the project before "_apis". A picture of another project is not this project's to give.
function ownImage(source:string,base:string,project:SourceProject,projectName:string) {
  const id=azureAttachmentId(source,base);
  if (!id) return;
  const url=new URL(source,base);
  const owner=decoded(/([^/]*)\/_apis\//iu.exec(url.pathname)?.[1]??'').toLowerCase();
  const organization=decoded(new URL(base).pathname.split('/').filter(Boolean).at(-1)??'').toLowerCase();
  if (owner && ![organization,'defaultcollection',project.id.toLowerCase(),projectName.toLowerCase()].includes(owner)) return;
  const name=Array.from((url.searchParams.get('fileName')??'').replace(/[\0-\x1f\x7f/\\]/gu,'_').trim()).slice(0,255).join('');
  return {id,name:name||id};
}

function ownImages(sources:string[],item:WorkItem,project:SourceProject,base:string) {
  const name=item.fields['System.TeamProject'];
  return sources.flatMap(source=>ownImage(source,base,project,typeof name==='string'?name:'')??[]);
}

export const descriptionImages=(item:WorkItem,project:SourceProject,base:string):ShownImage[]=>ownImages(workItemPictures(item),item,project,base)
  .map(image=>({...image,created:String(item.fields['System.CreatedDate']),author:null}));

// The pictures one page of comments shows.
export async function commentImages(client:AzureDevOpsClient,project:SourceProject,item:WorkItem,cursor:string|null) {
  const {rows,next}=await commentPage(client,project,{id:String(item.id),key:String(item.id)},cursor);
  return {next,images:rows.flatMap((raw):ShownImage[]=>{
    let comment:ReturnType<typeof readComment>;
    try {comment=readComment(raw);}
    catch {return [];}
    return ownImages(azureHtmlImages(comment.html),item,project,client.base).map(image=>({...image,created:comment.created,author:comment.author}));
  })};
}

// The files one comment shows now: none once it is deleted, undefined when it cannot be read.
export async function commentFiles(client:AzureDevOpsClient,project:SourceProject,item:WorkItem,id:string) {
  const raw=await client.optional(client.url(project.id,'wit/workItems/'+String(item.id)+'/comments/'+read(numericId,id),renderedComment,azureVersions.comments));
  if (raw===undefined || deletedComment(raw)) return new Set<string>();
  try {return new Set(ownImages(azureHtmlImages(readComment(raw).html),item,project,client.base).map(image=>image.id));}
  catch {return undefined;}
}

async function measuredImage(client:AzureDevOpsClient,project:SourceProject,image:ShownImage & {size?:number}):Promise<AzureFile> {
  const size=image.size??await client.measure(client.url(project.id,'wit/attachments/'+encodeURIComponent(image.id),{fileName:image.name,download:'true'}));
  return {kind:'attachment',...image,size,mediaType:mediaType(image.name),updated:image.created};
}

// The text gives no size, so each picture costs a request. `stopped` is why some of the pictures were not read.
export async function measuredImages(client:AzureDevOpsClient,project:SourceProject,images:(ShownImage & {size?:number})[]) {
  const items:AzureFile[]=[],problems:RecordProblem[]=[],started=Date.now();
  let stopped:unknown;
  for (let from=0;from<images.length && !stopped && (!from || !pauseLeft() && Date.now()-started<recordBudgetMs);from+=parallel)
    await Promise.all(images.slice(from,from+parallel).map(image=>measuredImage(client,project,image).then(item=>{items.push(item);},(error:unknown)=>{
      if (!(error instanceof SourceFailure) || !['unavailable','invalid-response'].includes(error.reason)) stopped??=error;
      else problems.push(error.reason==='unavailable'?{id:image.id,reason:'unavailable'}:rejectedRecord(image.id,error));
    })));
  const order=new Map(images.map((image,index)=>[image.id,index]));
  return {items:items.sort((a,b)=>order.get(a.id)!-order.get(b.id)!),problems,stopped};
}

// A text can only show files it still names, so every transferred file of the work item may be shown.
export async function transferredMedia(context:SourceRenderContext,issueId:string) {
  const known=(await context.attachmentReferences?.([issueId]))?.get(issueId);
  return known?.length?new Map(known.map(row=>[row.reference,row.localId])):undefined;
}
