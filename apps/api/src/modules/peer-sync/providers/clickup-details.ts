import {Readable} from 'node:stream';
import {clipCharacters,emptyDocument} from '@taskcup/shared';
import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceAttachmentBatch,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject} from '../project-source';
import {type ClickUpClient,count,invalid,isoTime,millis,read,taskId,user} from './clickup-http';
import {clickUpScope} from './clickup-spaces';
import {clickUpComment} from './clickup-text';

type Attachment=Extract<SourceItem,{kind:'attachment'}>;
type Inventory=Map<string,{item:Attachment;url:string}>;

const commentPage=25;
const remoteId=z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:-]+$/u);
const comment=z.object({id:remoteId,comment:z.array(z.object({text:z.string(),attributes:z.record(z.string(),z.unknown()).optional()}).passthrough()),
  comment_text:z.string(),user:user.nullable(),date:millis,reply_count:z.union([z.string(),z.number()]).optional()});
const interval=z.object({id:remoteId,start:millis.nullable(),time:z.union([z.string().regex(/^-?\d{1,15}$/u).transform(Number),z.number().int()]),date_added:millis});
const tracked=z.object({data:z.array(z.object({user:user.nullable(),intervals:z.array(interval)}))});
const file=z.object({id:remoteId,title:z.string().nullish(),extension:z.string().nullish(),mimetype:z.string().nullish(),date:millis,size:count,
  url:z.string().min(1).max(4096),user:user.nullish(),deleted:z.boolean().optional(),hidden:z.boolean().optional(),is_folder:z.boolean().nullish(),
  source:z.number().int().nullish()});
// https://developer.clickup.com/reference/gettask marks an uploaded file with source 1. Other sources are documents
// linked from cloud storage, whose URL opens the storage provider's page rather than the file.
const uploaded=1;
const taskFiles=z.object({id:taskId,space:z.object({id:z.string()}),archived:z.boolean().optional(),attachments:z.array(z.unknown()).optional()});
const emptyText=()=>({text:'',document:emptyDocument(),warnings:[]});

function commentItem(raw:unknown):SourceItem {
  const row=read(comment,raw);
  const created=isoTime(row.date);
  return {kind:'comment',id:row.id,author:row.user,created,updated:created,restricted:false,body:clickUpComment(row.comment,row.comment_text)};
}

function commentCursor(page:string|null):{start?:string;start_id?:string} {
  if (page===null) return {};
  const match=/^(\d{1,15}):([A-Za-z0-9_.-]{1,128})$/u.exec(page);
  if (!match) throw new SourceFailure('invalid-cursor');
  return {start:match[1]!,start_id:match[2]!};
}

async function comments(client:ClickUpClient,issue:SourceIssueIdentity,page:string|null):Promise<SourcePage<SourceItem>> {
  const position=commentCursor(page);
  const data=read(z.object({comments:z.array(z.unknown()).max(commentPage+1)}),await client.get('/task/'+issue.id+'/comment',position));
  const rows=data.comments.filter(raw=>!(position.start_id && read(z.object({id:remoteId}),raw).id===position.start_id));
  const replies:unknown[]=[];
  for (const raw of rows) {
    const parsed=comment.safeParse(raw);
    if (parsed.success && Number(parsed.data.reply_count??0)>0)
      replies.push(...read(z.object({comments:z.array(z.unknown())}),await client.get('/comment/'+parsed.data.id+'/reply')).comments);
  }
  const {items,problems}=parseRecords([...rows,...replies],commentItem);
  const last=read(z.object({id:remoteId,date:millis}).optional(),rows.at(-1));
  const next=data.comments.length>=commentPage && last?last.date+':'+last.id:null;
  return {items,next:next===page?null:next,...problems.length&&{problems}};
}

async function worklogs(client:ClickUpClient,issue:SourceIssueIdentity):Promise<SourcePage<SourceItem>> {
  const {data}=read(tracked,await client.get('/task/'+issue.id+'/time'));
  const items:SourceItem[]=data.flatMap(entry=>entry.intervals.filter(row=>row.time>0).map(row=>({
    kind:'worklog' as const,id:row.id,author:entry.user,created:isoTime(row.date_added),updated:isoTime(row.date_added),
    started:isoTime(row.start??row.date_added),seconds:Math.max(1,Math.round(row.time/1000)),body:emptyText(),restricted:false,
  })));
  return {items:[...new Map(items.map(item=>[item.id,item])).values()],next:null};
}

const mediaType=(value:string|null|undefined)=>value && /^[\w.+-]{1,127}\/[\w.+-]{1,127}$/u.test(value)?value.toLowerCase():'application/octet-stream';
function fileName(row:z.infer<typeof file>) {
  const name=clipCharacters((row.title??'').replace(/[\0-\x1f\x7f\p{Cs}/\\]/gu,'_').trim(),255).trim();
  if (name) return name;
  const extension=row.extension && /^[A-Za-z0-9]{1,16}$/u.test(row.extension)?'.'+row.extension:'';
  return 'attachment-'+row.id+extension;
}

async function inventory(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity) {
  const raw=await client.get('/task/'+read(taskId,issue.id));
  const task=read(taskFiles,raw);
  if (task.id!==issue.id || task.space.id!==clickUpScope(project).space || task.archived) throw new SourceFailure('unavailable');
  const files:Inventory=new Map();
  const parsed=parseRecords(task.attachments??[],value=>read(file,value));
  for (const row of parsed.items) {
    if (row.deleted || row.hidden || row.is_folder || row.source!=null && row.source!==uploaded) continue;
    const created=isoTime(row.date);
    files.set(row.id,{url:row.url,item:{kind:'attachment',id:row.id,name:fileName(row),size:row.size,mediaType:mediaType(row.mimetype),
      author:row.user??null,created,updated:created}});
  }
  return {files,problems:parsed.problems};
}

function attachmentBatch(client:ClickUpClient,files:Inventory):SourceAttachmentBatch {
  return {
    async read(id,maxBytes) {
      const found=files.get(id);
      if (!found) throw new SourceFailure('unavailable');
      if (!Number.isSafeInteger(maxBytes) || found.item.size>maxBytes) throw invalid();
      const bytes=await client.download(found.url,maxBytes);
      async function* bounded(stream:Readable) {
        let size=0;
        for await (const chunk of stream) {
          size+=Buffer.byteLength(chunk as Buffer);
          if (size>maxBytes) throw invalid();
          yield chunk as Buffer;
        }
      }
      return Readable.from(bounded(bytes),{objectMode:false});
    },
    async verify() {},
  };
}

export async function beginClickUpAttachments(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity) {
  return attachmentBatch(client,(await inventory(client,project,issue)).files);
}

export async function readClickUpAttachment(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number) {
  return (await beginClickUpAttachments(client,project,issue)).read(id,maxBytes);
}

export async function clickUpDetails(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  page:string|null):Promise<SourcePage<SourceItem>> {
  read(taskId,issue.id);
  if (kind==='comment') return comments(client,issue,page);
  if (page!==null) throw new SourceFailure('invalid-cursor');
  if (kind==='worklog') return worklogs(client,issue);
  const {files,problems}=await inventory(client,project,issue);
  return {items:[...files.values()].map(row=>row.item),next:null,attachmentBatch:attachmentBatch(client,files),...problems.length&&{problems}};
}
