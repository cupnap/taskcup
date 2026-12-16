import {Readable} from 'node:stream';
import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceItem,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from '../project-source';
import {count,invalid,nextOffset,offset,read} from './source-http';
import {entityId,instant,limited,millis,pageSize,person,personFields,visibility,visibilityFields,type YouTrackClient} from './youtrack-http';
import {visibleIssue} from './youtrack-issues';
import {youtrackMarkup,youtrackText} from './youtrack-text';

const author=person.nullish();
const comment=z.object({id:entityId,text:z.string().nullish(),usesMarkdown:z.boolean().nullish(),created:millis,updated:millis.nullish(),
  deleted:z.boolean().nullish(),author,visibility});
const workItem=z.object({id:entityId,text:z.string().nullish(),created:millis,updated:millis.nullish(),date:millis,author,
  duration:z.object({minutes:count.positive()})});
const file=z.object({id:entityId,name:z.string().min(1).max(255),size:count,mimeType:z.string().min(1).max(255).nullish(),created:millis,
  updated:millis.nullish(),removed:z.boolean().nullish(),url:z.string().min(1).max(4096).nullish(),author,visibility,
  comment:z.object({id:entityId,deleted:z.boolean().nullish(),visibility}).nullish()});
type File=z.infer<typeof file>;
const commentFields=`id,text,usesMarkdown,created,updated,deleted,author(${personFields}),visibility(${visibilityFields})`;
const workItemFields=`id,text,created,updated,date,author(${personFields}),duration(minutes)`;
const fileFields=`id,name,size,mimeType,created,updated,removed,url,author(${personFields}),visibility(${visibilityFields}),comment(id,deleted,visibility(${visibilityFields}))`;
const issueFiles=z.object({attachments:z.array(z.object({id:entityId,name:z.string(),removed:z.boolean().nullish(),visibility})).nullish()});

const path=(issue:SourceIssueIdentity,tail:string)=>'issues/'+encodeURIComponent(read(entityId,issue.id))+'/'+tail;
const restrictedFile=(f:File)=>limited(f.visibility) || Boolean(f.comment && (f.comment.deleted || limited(f.comment.visibility)));

async function inventory(client:YouTrackClient,issue:SourceIssueIdentity) {
  const parsed=parseRecords(await client.all(path(issue,'attachments'),fileFields,z.unknown()),raw=>read(file,raw));
  return {files:parsed.items.filter(f=>!f.removed),problems:parsed.problems};
}

function fileItem(f:File):SourceItem {
  const restricted=restrictedFile(f);
  return {kind:'attachment',id:f.id,name:f.name,size:f.size,mediaType:f.mimeType||'application/octet-stream',
    created:instant.parse(f.created),updated:instant.parse(f.updated??f.created),author:restricted?null:f.author??null,
    ...restricted && {restricted:true,confirmedPrivate:true as const},...f.comment && !restricted && {publicCommentIds:[f.comment.id]}};
}

// Text renders after the issue audience check that also lists the files it can embed.
async function fileReferences(client:YouTrackClient,project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext) {
  const known=(await context.attachmentReferences?.([issue.id]))?.get(issue.id);
  const raw=await visibleIssue(client,project,issue,known?.length?',attachments(id,name,removed,visibility('+visibilityFields+'))':'');
  if (!known?.length) return;
  const files=new Set((read(issueFiles,raw).attachments??[]).filter(a=>!a.removed && !limited(a.visibility)).map(a=>a.id));
  const result=new Map<string,string>(),ambiguous=new Set<string>();
  for (const {file:id,reference,localId} of known) if (files.has(id)) {
    if (result.has(reference)) ambiguous.add(reference);
    result.set(reference,localId);
  }
  for (const reference of ambiguous) result.delete(reference);
  return result;
}

export async function youtrackDetails(client:YouTrackClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null,context:SourceRenderContext) {
  const start=offset(cursor);
  if (kind==='attachment') {
    await visibleIssue(client,project,issue);
    const {files,problems}=await inventory(client,issue);
    return {items:files.slice(start,start+pageSize).map(fileItem),problems:start===0?problems:[],next:nextOffset(start,pageSize,start+pageSize<files.length)};
  }
  const page=kind==='comment'
    ?await client.page(path(issue,'comments'),commentFields,start,z.unknown(),{},cursor!==null)
    :await client.page(path(issue,'timeTracking/workItems'),workItemFields,start,z.unknown(),{},cursor!==null);
  const attachments=await fileReferences(client,project,issue,context);
  const rendering={projectKey:context.projectKey,...attachments && {attachments}};
  const parsed=parseRecords<SourceItem|null>(page.rows,raw=>{
    if (kind==='comment') {
      const c=read(comment,raw);
      if (c.deleted) return null;
      const hidden=limited(c.visibility);
      return {kind,id:c.id,created:instant.parse(c.created),updated:instant.parse(c.updated??c.created),author:hidden?null:c.author??null,restricted:hidden,
        body:hidden?{text:'',warnings:[]}:youtrackMarkup(c.text,c.usesMarkdown,rendering)};
    }
    const w=read(workItem,raw);
    return {kind,id:w.id,created:instant.parse(w.created),updated:instant.parse(w.updated??w.created),started:instant.parse(w.date),
      seconds:w.duration.minutes*60,author:w.author??null,restricted:false,body:youtrackText(w.text,rendering)};
  });
  return {items:parsed.items.filter((item):item is SourceItem=>item!==null),problems:parsed.problems,next:nextOffset(start,page.rows.length,page.more)};
}

async function availableFile(client:YouTrackClient,issue:SourceIssueIdentity,id:string) {
  const found=(await inventory(client,issue)).files.find(f=>f.id===id);
  if (!found) throw new SourceFailure('unavailable');
  if (restrictedFile(found)) throw new SourceFailure('restricted-attachment');
  return found;
}

export async function readYouTrackAttachment(client:YouTrackClient,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,
  onReference?:(reference:string)=>void) {
  read(entityId,id);
  await visibleIssue(client,project,issue);
  const original=await availableFile(client,issue,id);
  if (!Number.isSafeInteger(maxBytes) || original.size>maxBytes || !original.url) throw invalid();
  const bytes=await client.download(original.url,Math.max(1,original.size));
  onReference?.(original.name);
  async function* verified(stream:Readable) {
    let size=0;
    for await (const chunk of stream) {
      size+=Buffer.byteLength(chunk as Buffer);
      if (size>original.size) throw invalid();
      yield chunk as Buffer;
    }
    if (size!==original.size) throw new SourceFailure('retry');
    // A file restricted or replaced while it downloaded is not imported.
    await visibleIssue(client,project,issue);
    const current=await availableFile(client,issue,id);
    if (current.size!==original.size || current.name!==original.name || current.created!==original.created) throw new SourceFailure('retry');
  }
  return Readable.from(verified(bytes),{objectMode:false});
}
