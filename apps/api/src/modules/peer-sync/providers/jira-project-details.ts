import {parseRecords} from '../project-records';
import {z} from 'zod';
import {SourceFailure,type RecordProblem,type SourceAttachmentReference,type SourceItem,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {allowsMissingIssueSecurity,securityReadable} from './jira-project-access';
import {convertAdf} from './jira-adf';
import {identity,jiraProjectId,personShape,scope} from './jira-project-http';
import {checkStatus,count,identifier,invalid,nextOffset,offset,pageResponse,read,timestamp} from './source-http';

export const fileSchema=z.object({id:z.union([jiraProjectId,count.positive()]).transform(String),filename:identifier,mimeType:identifier,
  size:count,author:personShape.nullish(),created:timestamp});
const issueFiles=identity.extend({fields:scope.extend({description:z.unknown().optional(),attachment:z.array(z.unknown()),comment:z.object({total:count})})});
const base=z.object({id:jiraProjectId,created:timestamp,updated:timestamp,author:personShape.nullish(),visibility:z.unknown().optional(),
  properties:z.array(z.object({key:z.string(),value:z.unknown()})).optional()});
const commentAudience=base.pick({properties:true,visibility:true}).extend({jsdPublic:z.boolean().optional(),parentId:z.unknown().optional()});
export const comments=base.merge(commentAudience).extend({body:z.unknown()});
const worklogs=base.extend({comment:z.unknown().optional(),started:timestamp,timeSpentSeconds:count.positive()});
const page=z.object({startAt:count,total:count});
const size=50;
export async function visibleIssue(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,files:boolean,description=false) {
  read(identity,issue);
  const fields='project,security'+(files?',attachment,comment':'')+(description?',description':'');
  const raw=await pageResponse(transport,'/issue/'+issue.id+'?fields='+fields);
  const seen=read(identity.extend({fields:scope}),raw);
  if (seen.id!==issue.id || seen.fields.project.id!==project.id || !seen.key.startsWith(project.key+'-') ||
      !securityReadable(seen.fields.security,seen.fields.security===undefined && await allowsMissingIssueSecurity(transport,project)))
    throw new SourceFailure('unavailable');
  return raw;
}

function restricted(item:Pick<z.infer<typeof base>,'visibility'|'properties'>) {
  return item.visibility!=null || Boolean(item.properties?.some(p=>p.key==='sd.public.comment' &&
    !(p.value && typeof p.value==='object' && 'internal' in p.value && p.value.internal===false)));
}

export const privateComment=(c:z.infer<typeof commentAudience>)=>restricted(c) || c.jsdPublic===false || c.parentId!=null;

// A restricted comment can identify a particular attachment in ADF. Older files with a
// previously verified public receipt retain that provenance when an unrelated comment arrives.
function mentionsFile(raw:unknown,file:string,reference?:string,includeUnknown=true):boolean {
  if (!raw || typeof raw!=='object') return false;
  const node=raw as {type?:string;attrs?:{id?:string;url?:string};content?:unknown[]};
  if (node.type==='media' || node.type==='mediaInline') {
    // An unrecognized media reference cannot exclude this file.
    const id=node.attrs?.id;
    if (!id) return includeUnknown;
    return id===file || id===reference || includeUnknown && !reference && !/^\d+$/.test(id);
  }
  return Array.isArray(node.content) && node.content.some(child=>mentionsFile(child,file,reference,includeUnknown));
}

async function commentBodies(transport:PeerTransport,issue:SourceIssueIdentity,total:number) {
  let start=0;
  const privateBodies:unknown[]=[],visible:{id:string;body:unknown}[]=[];
  while (start<total) {
    const params=new URLSearchParams({startAt:String(start),maxResults:String(size),expand:'properties'});
    const response=read(page.extend({comments:z.array(z.unknown()).max(size)}),
      await pageResponse(transport,'/issue/'+issue.id+'/comment?'+params));
    if (response.startAt!==start || response.total!==total || !response.comments.length) throw new SourceFailure('retry');
    for (const raw of response.comments) {
      const row=commentAudience.extend({id:jiraProjectId,body:z.unknown()}).safeParse(raw);
      if (!row.success) privateBodies.push(null);
      else if (privateComment(row.data)) privateBodies.push(row.data.body);
      else visible.push(row.data);
    }
    start+=response.comments.length;
  }
  return {privateBodies,visible};
}

export async function attachmentInventory(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,context?:SourceRenderContext,problems?:RecordProblem[],freshReferences?:ReadonlyMap<string,string>) {
  const owned=context?.ownedFileReferences;
  const {attachment,comment,description}=read(issueFiles,await visibleIssue(transport,project,issue,true,Boolean(owned?.size))).fields;
  const {privateBodies:bodies,visible}=attachment.length?await commentBodies(transport,issue,comment.total):{privateBodies:[],visible:[]};
  const parsed=parseRecords(attachment,value=>read(fileSchema,value));
  problems?.push(...parsed.problems);
  const references=bodies.length || visible.length?await context?.attachmentReferences?.([issue.id]):undefined;
  const byFile=new Map(references?.get(issue.id)?.map(ref=>[ref.file,ref.reference]));
  const inventory=new Map(parsed.items.map(file=>{
    const ref=freshReferences?.get(file.id)??byFile.get(file.id)??owned?.get(file.id)??undefined;
    const publicCommentIds=visible.filter(c=>mentionsFile(c.body,file.id,ref,false)).map(c=>c.id);
    const issueBody=Boolean(owned?.has(file.id) && mentionsFile(description,file.id,ref,false));
    const confirmedPrivate=bodies.some(body=>mentionsFile(body,file.id,ref,false));
    const restricted=confirmedPrivate || !context?.approvedFiles?.has(file.id) && bodies.length>0 &&
      (!context?.knownFiles?.has(file.id) || bodies.some(body=>!body || mentionsFile(body,file.id,ref)));
    return [file.id,{...file,restricted,publicCommentIds,...issueBody&&{issueBody:true as const},...confirmedPrivate&&{confirmedPrivate:true as const}}];
  }));
  // A list can drift while paging. Reopening requires a positive audience check by identity.
  if (owned?.size) {
    const ids=[...new Set([...owned.keys()].flatMap(id=>inventory.get(id)?.publicCommentIds??[]))];
    const verified=new Set<string>();
    for (let start=0;start<ids.length;start+=size)
      for (const id of await publicComments(transport,ids.slice(start,start+size))) verified.add(id);
    for (const id of owned.keys()) {
      const file=inventory.get(id);
      if (file) file.publicCommentIds=file.publicCommentIds.filter(comment=>verified.has(comment));
    }
  }
  return inventory;
}

// A receipt is issue-scoped. Recheck that the remote file still belongs to this issue and can be
// shown to its entire audience before using that receipt to render a local attachment reference.
export async function readableMedia(transport:PeerTransport,issue:SourceIssueIdentity,raw:unknown,known:SourceAttachmentReference[]) {
  const shape=z.object({fields:z.object({attachment:z.array(fileSchema.pick({id:true})),comment:z.object({total:count})})});
  const {attachment,comment}=read(shape,raw).fields;
  const files=new Set(attachment.map(f=>f.id));
  const result=new Map<string,string>();
  const ambiguous=new Set<string>();
  for (const {file,reference,localId} of known) if (files.has(file)) {
    if (result.has(reference)) ambiguous.add(reference);
    result.set(reference,localId);
  }
  for (const ref of ambiguous) result.delete(ref);
  if (result.size) for (const body of (await commentBodies(transport,issue,comment.total)).privateBodies) {
    for (const row of known) if (!body || mentionsFile(body,row.file,row.reference)) result.delete(row.reference);
  }
  return result;
}

export async function detailPage(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null,context:SourceRenderContext,
  onInventory?:(inventory:Awaited<ReturnType<typeof attachmentInventory>>)=>void) {
  const start=offset(cursor);
  const rendering={...context,baseUrl:transport.site.baseUrl};
  if (kind==='attachment') {
    const problems:RecordProblem[]=[];
    const inventory=await attachmentInventory(transport,project,issue,context,problems);
    onInventory?.(inventory);
    const files=[...inventory.values()];
    return {problems:start===0?problems:[],items:files.slice(start,start+size).map((f):SourceItem=>({kind,id:f.id,name:f.filename,mediaType:f.mimeType,size:f.size,
      created:f.created,updated:f.created,...(f.publicCommentIds.length || context.ownedFileReferences?.has(f.id))&&{publicCommentIds:f.publicCommentIds},...f.issueBody&&{issueBody:f.issueBody},author:f.restricted?null:f.author??null,...f.restricted&&{restricted:true},...f.confirmedPrivate&&{confirmedPrivate:true}})),next:nextOffset(start,size,start+size<files.length)};
  }
  read(identity,issue);
  const params=new URLSearchParams({startAt:String(start),maxResults:String(size),expand:'properties'});
  const data=await pageResponse(transport,'/issue/'+issue.id+'/'+kind+'?'+params);
  // Read security after the details request: a move or a visibility change in flight invalidates the response.
  const known=(await context.attachmentReferences?.([issue.id]))?.get(issue.id);
  const current=await visibleIssue(transport,project,issue,Boolean(known?.length));
  if (known?.length) rendering.attachments=await readableMedia(transport,issue,current,known);
  const info=read(page,data);
  if (info.startAt!==start) throw invalid();
  const rows=read(z.array(z.unknown()).max(size),read(z.record(z.string(),z.unknown()),data)[kind==='comment'?'comments':'worklogs']);
  if (rows.length && start+rows.length>info.total) throw invalid();
  const parsed=parseRecords<SourceItem>(rows,raw=>{
    if (kind==='comment') {
      const c=read(comments,raw),hidden=privateComment(c);
      return {kind,id:c.id,created:c.created,updated:c.updated,author:c.author??null,restricted:hidden,
        body:hidden?{text:'',warnings:[]}:convertAdf(c.body,rendering)};
    }
    const w=read(worklogs,raw),hidden=restricted(w);
    return {kind,id:w.id,created:w.created,updated:w.updated,started:w.started,seconds:w.timeSpentSeconds,author:w.author??null,
      restricted:hidden,body:hidden?{text:'',warnings:[]}:convertAdf(w.comment??null,rendering)};
  });
  return {...parsed,next:nextOffset(start,rows.length,start+rows.length<info.total)};
}

export async function fileMeta(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,id:string) {
  const file=(await attachmentInventory(transport,project,issue)).get(id);
  if (!file) throw new SourceFailure('unavailable');
  if (file.restricted) throw new SourceFailure('restricted-attachment');
  return file;
}

export async function publicComments(transport:PeerTransport,ids:string[]) {
  // Jira's bulk comment lookup enforces Browse Projects and comment visibility.
  const numbers=ids.map(id=>Number(read(jiraProjectId,id)));
  if (!numbers.every(Number.isSafeInteger)) throw invalid();
  const reply=await transport.readPostPage('/comment/list?expand=properties',{ids:numbers});
  checkStatus(reply);
  let raw:unknown;
  try {raw=JSON.parse(reply.body.toString('utf8'));} catch {throw invalid();}
  const result=read(page.extend({startAt:z.literal(0),isLast:z.literal(true),values:z.array(commentAudience.extend({id:jiraProjectId}))}),raw);
  const returned=new Set(result.values.map(c=>c.id)),requested=new Set(ids);
  if (result.total!==result.values.length || returned.size!==result.total || [...returned].some(id=>!requested.has(id))) throw invalid();
  return new Set(result.values.filter(c=>!privateComment(c)).map(c=>c.id));
}

export async function hiddenDetailIds(transport:PeerTransport,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]) {
  const hidden=new Set<string>();
  for (const id of ids) {
    const resource='/issue/'+read(jiraProjectId,issue.id)+'/'+kind+'/'+read(jiraProjectId,id)+'?expand=properties';
    const reply=await transport.readPage(resource);
    if ([403,404,410].includes(reply.status)) {hidden.add(id);continue;}
    checkStatus(reply);
    let raw:unknown;
    try {raw=JSON.parse(reply.body.toString('utf8'));} catch {continue;}
    const row=commentAudience.extend({id:jiraProjectId}).safeParse(raw);
    if (row.success && row.data.id===id && (kind==='comment'?privateComment(row.data):restricted(row.data))) hidden.add(id);
  }
  if (hidden.size) await visibleIssue(transport,project,issue,false);
  return hidden;
}
