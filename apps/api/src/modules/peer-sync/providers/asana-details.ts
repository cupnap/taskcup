import {Readable} from 'node:stream';
import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceRenderContext,type SourceWebLink} from '../project-source';
import {type AsanaClient,asanaRecords,gid,label,present,userShape} from './asana-http';
import {convertAsanaText} from './asana-html';
import {checkStatus,count,invalid,read,timestamp} from './source-http';

type Context=SourceRenderContext & {baseUrl:string};
const offset=z.string().min(1).max(4096);
const story=z.object({gid,created_at:timestamp,created_by:userShape.nullish(),resource_subtype:z.string(),text:z.string().nullish(),html_text:z.string().nullish()});
const entry=z.object({gid,duration_minutes:count,entered_on:z.string().date(),created_by:userShape.nullish()});
const file=z.object({gid,name:z.string(),resource_subtype:z.string(),created_at:timestamp,size:count.nullish(),
  view_url:z.string().max(8192).nullish(),permanent_url:z.string().max(8192).nullish()});
const download=z.object({gid,resource_subtype:z.string(),size:count.optional(),download_url:z.string().url().nullish(),parent:z.object({gid}).nullish()});
const unknownMedia='application/octet-stream';

function cursor(page:string|null) {
  if (page===null) return null;
  const parsed=offset.safeParse(page);
  if (!parsed.success) throw new SourceFailure('invalid-cursor');
  return parsed.data;
}

async function comments(client:AsanaClient,task:string,page:string|null,context:Context):Promise<SourcePage<SourceItem>> {
  const result=await client.page('/tasks/'+task+'/stories',{resource_subtype:'comment_added',
    opt_fields:'created_at,created_by.name,created_by.email,resource_subtype,text,html_text'},cursor(page));
  const known=(await context.attachmentReferences?.([task]))?.get(task);
  const rendering=known?.length?{...context,attachments:new Map(known.map(file=>[file.reference,file.localId]))}:context;
  const parsed=asanaRecords(result.data,value=>{
    const row=read(story,value);
    if (row.resource_subtype!=='comment_added') return null;
    const body=convertAsanaText(row.html_text,row.text,rendering);
    return {kind:'comment' as const,id:row.gid,author:row.created_by??null,created:row.created_at,updated:row.created_at,restricted:false,
      body:{text:body.text,warnings:body.warnings,...body.document&&{document:body.document}}};
  });
  return {items:parsed.items.filter(present),problems:parsed.problems,next:result.next};
}

async function worklogs(client:AsanaClient,task:string,page:string|null):Promise<SourcePage<SourceItem>> {
  let result;
  try {
    result=await client.page('/tasks/'+task+'/time_tracking_entries',{opt_fields:'duration_minutes,entered_on,created_by.name,created_by.email'},cursor(page));
  } catch (error) {
    // Time tracking belongs to paid plans; without it the task has no worklogs.
    if (error instanceof SourceFailure && error.reason==='unavailable') return {items:[],next:null};
    throw error;
  }
  const parsed=asanaRecords(result.data,value=>{
    const row=read(entry,value);
    if (!row.duration_minutes) return null;
    const started=row.entered_on+'T00:00:00.000Z';
    return {kind:'worklog' as const,id:row.gid,author:row.created_by??null,created:started,updated:started,started,
      seconds:row.duration_minutes*60,body:{text:'',warnings:[]},restricted:false};
  });
  return {items:parsed.items.filter(present),problems:parsed.problems,next:result.next};
}

async function attachments(client:AsanaClient,task:string,page:string|null):Promise<SourcePage<SourceItem>> {
  const result=await client.page('/attachments',{parent:task,opt_fields:'name,resource_subtype,created_at,size,view_url,permanent_url'},cursor(page));
  const problems:{id:string;reason:string;values?:string[]}[]=[],links:SourceWebLink[]=[];
  const parsed=asanaRecords(result.data,value=>{
    const row=read(file,value);
    // Files in Google Drive, Dropbox and other hosts have no bytes stored in Asana. The address of the host is null
    // when Asana does not know it; the permanent one opens the file through Asana.
    if (row.resource_subtype!=='asana' || row.size==null) {
      const url=row.view_url??row.permanent_url;
      if (url) links.push({id:row.gid,title:row.name,url});
      else problems.push({id:row.gid,reason:'external-attachment',values:[row.name]});
      return null;
    }
    return {kind:'attachment' as const,id:row.gid,author:null,created:row.created_at,updated:row.created_at,
      name:label(row.name,row.gid),size:row.size,mediaType:unknownMedia};
  });
  return {items:parsed.items.filter(present),problems:[...parsed.problems,...problems],links,next:result.next};
}

// 1.3.0 passed over files that are stored outside Asana.
export const asanaRevisedDetails:readonly SourceItem['kind'][]=['attachment'];

export function asanaDetails(client:AsanaClient,issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null,context:Context) {
  const task=read(gid,issue.id);
  if (kind==='comment') return comments(client,task,page,context);
  if (kind==='worklog') return worklogs(client,task,page);
  return attachments(client,task,page);
}

export async function asanaAttachment(client:AsanaClient,issue:SourceIssueIdentity,id:string,maxBytes:number,onReference?:(reference:string)=>void) {
  const meta=read(download,await client.get('/attachments/'+read(gid,id),{opt_fields:'resource_subtype,size,download_url,parent'}));
  if (meta.gid!==id || meta.parent?.gid!==issue.id || meta.resource_subtype!=='asana' || meta.size===undefined || !meta.download_url)
    throw new SourceFailure('unavailable');
  if (!Number.isSafeInteger(maxBytes) || meta.size>maxBytes) throw invalid();
  const reply=await client.download(meta.download_url,Math.max(1,meta.size));
  // An expired signature answers 403; a fresh metadata read issues a new URL.
  if (reply.status===403) throw new SourceFailure('retry');
  checkStatus(reply);
  const bytes=reply.stream;
  if (!bytes) throw invalid();
  onReference?.(id);
  const expected=meta.size;
  async function* verified(stream:Readable) {
    let size=0;
    for await (const chunk of stream) {
      size+=Buffer.byteLength(chunk as Buffer);
      if (size>expected) throw invalid();
      yield chunk as Buffer;
    }
    if (size!==expected) throw new SourceFailure('retry');
  }
  return Readable.from(verified(bytes),{objectMode:false});
}
