import {Readable} from 'node:stream';
import {clipCharacters} from '@taskcup/shared';
import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceAttachmentBatch,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject,type SourceWebLink} from '../project-source';
import {type ClickUpClient,count,invalid,isoTime,millis,read,recordId,taskId,user} from './clickup-http';
import {refused} from './clickup-budget';
import {clickUpScope} from './clickup-spaces';
import {clickUpComment} from './clickup-text';
import {clickUpWorklogs} from './clickup-time';

type Attachment=Extract<SourceItem,{kind:'attachment'}>;
type Inventory=Map<string,{item:Attachment;url:string}>;

const commentPage=25;
const comment=z.object({id:recordId,comment:z.array(z.object({text:z.string(),attributes:z.record(z.string(),z.unknown()).optional()}).passthrough()),
  comment_text:z.string(),user:user.nullable(),date:millis,reply_count:z.union([z.string(),z.number()]).optional()});
const file=z.object({id:recordId,title:z.string().nullish(),extension:z.string().nullish(),mimetype:z.string().nullish(),date:millis,size:count,
  url:z.string().min(1).max(4096),user:user.nullish()});
const entry=z.object({id:recordId,title:z.string().nullish(),url:z.string().min(1).max(4096),deleted:z.boolean().nullish(),hidden:z.boolean().nullish(),
  is_folder:z.boolean().nullish(),source:z.number().int().nullish()});
// https://developer.clickup.com/reference/gettask marks an uploaded file with source 1. Other sources are documents
// linked from cloud storage, whose URL opens the storage provider's page rather than the file.
const uploaded=1;
const taskFiles=z.object({id:taskId,space:z.object({id:z.string()}),attachments:z.array(z.unknown()).optional()});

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
  let rows=data.comments.filter(raw=>!(position.start_id && read(z.object({id:recordId}),raw).id===position.start_id)),cut=false;
  const replies:unknown[]=[];
  for (const [index,raw] of rows.entries()) {
    const parsed=comment.safeParse(raw);
    if (!parsed.success || !(Number(parsed.data.reply_count??0)>0)) continue;
    try {
      replies.push(...read(z.object({comments:z.array(z.unknown())}),await client.get('/comment/'+parsed.data.id+'/reply')).comments);
    } catch (error) {
      if (!index || !refused(error)) throw error;
      [rows,cut]=[rows.slice(0,index),true];
      break;
    }
  }
  const {items,problems}=parseRecords([...rows,...replies],commentItem);
  const last=read(z.object({id:recordId,date:millis}).optional(),rows.at(-1));
  const next=(cut || data.comments.length>=commentPage) && last?last.date+':'+last.id:null;
  return {items,next:next===page?null:next,...problems.length&&{problems}};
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
  if (task.id!==issue.id || task.space.id!==clickUpScope(project).space) throw new SourceFailure('unavailable');
  const files:Inventory=new Map(),links:SourceWebLink[]=[];
  const parsed=parseRecords(task.attachments??[],value=>{
    const {id,title,url,deleted,hidden,is_folder:folder,source}=read(entry,value);
    if (deleted || hidden) return null;
    if (!folder && (source==null || source===uploaded)) return read(file,value);
    links.push({id,title:title??'',url});
    return null;
  });
  for (const row of parsed.items) {
    if (!row) continue;
    const created=isoTime(row.date);
    files.set(row.id,{url:row.url,item:{kind:'attachment',id:row.id,name:fileName(row),size:row.size,mediaType:mediaType(row.mimetype),
      author:row.user??null,created,updated:created}});
  }
  return {files,links,problems:parsed.problems};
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

// 1.3.0 passed over links to files in cloud storages and the notes of tracked time.
export const clickUpRevisedDetails:readonly SourceItem['kind'][]=['worklog','attachment'];

export async function clickUpDetails(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  page:string|null):Promise<SourcePage<SourceItem>> {
  read(taskId,issue.id);
  if (kind==='comment') return comments(client,issue,page);
  if (page!==null) throw new SourceFailure('invalid-cursor');
  if (kind==='worklog') return clickUpWorklogs(client,project,issue);
  const {files,links,problems}=await inventory(client,project,issue);
  return {items:[...files.values()].map(row=>row.item),links,next:null,attachmentBatch:attachmentBatch(client,files),...problems.length&&{problems}};
}
