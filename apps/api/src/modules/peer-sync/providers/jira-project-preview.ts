import {z} from 'zod';
import {ApiError} from '../../../core';
import type {SourceIssue,SourceItem,SourceProject,SourceRenderContext} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {convertAdf} from './jira-adf';
import {allowsMissingIssueSecurity,securityReadable} from './jira-project-access';
import {comments,fileSchema,privateComment} from './jira-project-details';
import {identity,jiraProjectId,scope} from './jira-project-http';
import {checkStatus,count,invalid,read,timestamp} from './source-http';

type Available=Extract<SourceIssue,{availability:'available'}>;
type Comment=z.output<typeof comments>;
type Context=SourceRenderContext & {baseUrl:string};
const fragment=z.object({startAt:z.literal(0),total:count,comments:z.array(z.object({id:jiraProjectId})).max(50)})
  .refine(page=>page.comments.length===page.total && new Set(page.comments.map(c=>c.id)).size===page.total);
const sample=z.object({fields:z.object({comment:fragment})});
const current=identity.extend({fields:scope.extend({updated:timestamp,comment:fragment,attachment:z.array(fileSchema)})});
const commentPage=z.object({startAt:z.literal(0),isLast:z.literal(true),total:count,values:z.array(comments)});
const checkPage=z.object({issues:z.array(z.unknown())});

export async function readBulkPage(transport:PeerTransport,path:'/comment/list?expand=properties'|'/issue/bulkfetch',body:unknown) {
  const reply=await transport.readPostPage(path,body).catch((error:unknown)=>{
    if (error instanceof ApiError && (error.getResponse() as {error:{code:string}}).error.code==='OUTBOUND_SIZE') return;
    throw error;
  });
  // A tenant or fixture can omit the bulk operation. Use the complete issue-specific routes.
  if (!reply || [400,403,404].includes(reply.status)) return;
  checkStatus(reply);
  try {return JSON.parse(reply.body.toString('utf8')) as unknown;}
  catch {throw invalid();}
}

async function getComments(transport:PeerTransport,ids:string[]) {
  const result=new Map<string,Comment>();
  for (let offset=0;offset<ids.length;offset+=50) {
    const expected=ids.slice(offset,offset+50);
    const numbers=expected.map(Number);
    if (!numbers.every(Number.isSafeInteger)) continue;
    const raw=await readBulkPage(transport,'/comment/list?expand=properties',{ids:numbers});
    if (raw===undefined) return result;
    const page=commentPage.safeParse(raw);
    if (!page.success || page.data.values.length!==page.data.total) continue;
    const found=new Map(page.data.values.map(c=>[c.id,c]));
    if (found.size!==page.data.values.length) continue;
    for (const id of expected) {
      const row=found.get(id);
      if (row) result.set(id,row);
    }
  }
  return result;
}

function previewItems(details:Comment[],files:z.output<typeof fileSchema>[],context:Context):Available['previewItems'] {
  const hidden=details.some(privateComment);
  return {
    comment:details.map(c=>{
      const restricted=privateComment(c);
      return {id:c.id,kind:'comment',author:restricted?null:c.author??null,created:c.created,updated:c.updated,restricted,
        body:restricted?{text:'',warnings:[]}:convertAdf(c.body,context)};
    }),
    attachment:files.map((f):SourceItem=>({kind:'attachment',id:f.id,name:f.filename,size:f.size,mediaType:f.mimeType,
      author:hidden?null:f.author??null,created:f.created,updated:f.created,restricted:hidden})),
  };
}

export async function previewJiraIssueDetails(transport:PeerTransport,project:SourceProject,context:Context,items:SourceIssue[],raw:unknown[]) {
  const candidates=new Map<string,{index:number;issue:Available;ids:string[]}>();
  for (const [index,issue] of items.entries()) {
    if (issue.availability!=='available' || !issue.comments) continue;
    const parsed=sample.safeParse(raw[index]);
    if (parsed.success) candidates.set(issue.id,{index,issue,ids:parsed.data.fields.comment.comments.map(row=>row.id)});
  }
  if (!candidates.size) return items;
  const listed=await getComments(transport,[...new Set([...candidates.values()].flatMap(row=>row.ids))]);
  const complete=[...candidates.values()].filter(row=>row.ids.every(id=>listed.has(id)));
  if (!complete.length) return items;
  // Search fragments identify candidates. Recheck issue scope and complete membership after retrieving
  // the audience-expanded comments. Any unproven fragment falls back to the dedicated detail routes.
  const verified=await readBulkPage(transport,'/issue/bulkfetch',{issueIdsOrKeys:complete.map(row=>row.issue.id),
    fields:['project','security','updated','comment','attachment']});
  if (verified===undefined) return items;
  let allowMissing:boolean|undefined;
  for (const raw of read(checkPage,verified).issues) {
    const known=identity.safeParse(raw),scopeRow=scope.safeParse((raw as {fields?:unknown}|null)?.fields);
    if (!known.success || !scopeRow.success) continue;
    const row=candidates.get(known.data.id);
    if (!row) continue;
    const fields=scopeRow.data;
    if (fields.project.id!==project.id) {
      items[row.index]={...known.data,availability:'unavailable'};
      continue;
    }
    if (fields.security===undefined) allowMissing??=await allowsMissingIssueSecurity(transport,project);
    if (!securityReadable(fields.security,Boolean(allowMissing))) {
      items[row.index]={...known.data,availability:'restricted',...fields.security===undefined&&{securityUnknown:true}};
      continue;
    }
    const checked=current.safeParse(raw);
    if (!checked.success || checked.data.fields.updated!==row.issue.updated || known.data.key!==row.issue.key) continue;
    const {comment,attachment}=checked.data.fields;
    const ids=new Set(comment.comments.map(c=>c.id));
    if (ids.size!==row.ids.length || row.ids.some(id=>!ids.has(id) || !listed.has(id))) continue;
    items[row.index]={...row.issue,previewItems:previewItems(row.ids.map(id=>listed.get(id)!),attachment,context)};
  }
  return items;
}
