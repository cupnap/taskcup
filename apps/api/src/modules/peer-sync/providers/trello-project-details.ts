import {Readable} from 'node:stream';
import {z} from 'zod';
import {clipCharacters} from '@taskcup/shared';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject} from '../project-source';
import {identifier,sourceEnum} from './source-http';
import {invalid,query,read,trelloId,trelloTime,type TrelloClient} from './trello-http';
import {trelloPerson} from './trello-project-boards';
import {attachmentFields,attachmentShape,cardResponse} from './trello-project-cards';
import {trelloText} from './trello-project-text';

// https://developer.atlassian.com/cloud/trello/guides/rest-api/action-types/: comments that came with a copied card are
// copyCommentCard actions. The card badge counts them too.
const commentTypes=['commentCard','copyCommentCard'] as const;
const comment=z.object({id:trelloId,type:sourceEnum(commentTypes,'commentCard'),date:trelloTime,memberCreator:z.unknown().optional(),
  data:z.object({text:z.string().max(1_000_000),card:z.object({id:trelloId})})});
const commentPage=1000;
const cursorShape=z.object({before:trelloId,seen:z.number().int().safe().positive()}).strict();
type File=z.output<typeof attachmentShape>;

function commentCursor(page:string|null) {
  if (page===null) return null;
  try {return cursorShape.parse(JSON.parse(page));}
  catch {throw new SourceFailure('invalid-cursor');}
}

async function cardFiles(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity) {
  const id=read(trelloId,issue.id);
  const raw=await cardResponse(client,project,'/cards/'+id+query({fields:'id,idBoard',attachments:'true',attachment_fields:attachmentFields}));
  const card=read(z.object({id:trelloId,idBoard:trelloId,attachments:z.array(z.unknown()).max(10000)}),raw);
  if (card.id!==id) throw invalid();
  if (card.idBoard!==project.id) throw new SourceFailure('unavailable');
  return parseRecords(card.attachments,row=>read(attachmentShape,row)).items.filter(file=>file.isUpload);
}

function fileItem(file:File):SourceItem {
  if (file.bytes==null) throw invalid();
  const name=clipCharacters((file.name??'').replace(/[\0\p{Cc}]/gu,' ').trim(),255)||file.id;
  return {kind:'attachment',id:file.id,name,size:file.bytes,mediaType:read(identifier,file.mimeType||'application/octet-stream'),
    author:null,created:file.date,updated:file.date};
}

// https://developer.atlassian.com/cloud/trello/rest/api-group-cards/ lists card comments as commentCard actions, newest first.
async function comments(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity,page:string|null):Promise<SourcePage<SourceItem>> {
  const id=read(trelloId,issue.id);
  const cursor=commentCursor(page);
  const params={filter:commentTypes.join(','),limit:String(commentPage),memberCreator_fields:'fullName,username',...cursor&&{before:cursor.before}};
  const raw=read(z.array(z.unknown()).max(commentPage),await cardResponse(client,project,'/cards/'+id+'/actions'+query(params)));
  const card=read(z.object({id:trelloId,idBoard:trelloId,badges:z.object({comments:z.number().int().safe().nonnegative()})}),
    await cardResponse(client,project,'/cards/'+id+query({fields:'id,idBoard,badges'})));
  if (card.idBoard!==project.id) throw new SourceFailure('unavailable');
  const ids=raw.map(row=>read(z.object({id:trelloId}),row).id);
  const more=raw.length===commentPage;
  if ((cursor && ids.some(value=>value>=cursor.before)) || (more && ids.some((value,index)=>index>0 && value>=ids[index-1]!))) throw invalid();
  const seen=(cursor?.seen??0)+raw.length;
  // A short final page must account for every comment the card reports; otherwise comments moved under the cursor.
  if (!more && seen!==card.badges.comments) throw new SourceFailure('retry');
  const parsed=parseRecords(raw,value=>{
    const row=read(comment,value);
    if (row.data.card.id!==id) throw invalid();
    const author=row.memberCreator===undefined?null:trelloPerson(row.memberCreator,false);
    return {kind:'comment' as const,id:row.id,author,created:row.date,updated:row.date,restricted:false,body:trelloText(row.data.text)};
  });
  return {...parsed,next:more?JSON.stringify({before:ids.at(-1),seen}):null};
}

export async function trelloDetails(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  page:string|null):Promise<SourcePage<SourceItem>> {
  if (kind==='comment') return comments(client,project,issue,page);
  if (kind==='worklog' || page!==null) return {items:[],next:null};
  return {...parseRecords(await cardFiles(client,project,issue),value=>fileItem(value as File)),next:null};
}

// A comment that is no longer among the card's comment actions was deleted or moved away. The card's actions are read a
// thousand at a time: one request per comment would exceed the 100 requests per 10 seconds of a token on a busy card.
export async function trelloHiddenComments(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity,ids:string[]) {
  const id=read(trelloId,issue.id);
  const present=new Set<string>();
  let before:string|undefined;
  try {
    for (;;) {
      const raw=read(z.array(z.unknown()).max(commentPage),await cardResponse(client,project,'/cards/'+id+'/actions'+
        query({filter:commentTypes.join(','),limit:String(commentPage),fields:'id',memberCreator:'false',...before&&{before}})));
      const rows=raw.map(row=>read(z.object({id:trelloId}),row).id);
      if (rows.some((value,index)=>(before!==undefined && value>=before) || index>0 && value>=rows[index-1]!)) throw invalid();
      for (const row of rows) present.add(row);
      if (rows.length<commentPage) break;
      before=rows.at(-1);
    }
  } catch (error) {
    if (!(error instanceof SourceFailure) || error.reason!=='unavailable') throw error;
    return new Set(ids);
  }
  return new Set(ids.filter(value=>!present.has(value)));
}

function downloadName(file:File) {
  let url:URL;
  try {url=new URL(file.url);} catch {url=new URL('invalid:');}
  const match=/\/attachments\/([0-9a-f]{24})\/download\/([A-Za-z0-9._~%!$&'()*+,;=:@-]{1,1024})$/u.exec(url.pathname);
  return match?.[1]===file.id && !/^\.+$/u.test(match[2]!)?match[2]!:encodeURIComponent(file.name||file.id);
}

// https://developer.atlassian.com/cloud/trello/guides/rest-api/authorization/ downloads uploads only through the API host with the same header.
export async function trelloAttachment(client:TrelloClient,project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number) {
  const file=(await cardFiles(client,project,issue)).find(row=>row.id===read(trelloId,id));
  if (!file) throw new SourceFailure('unavailable');
  const item=fileItem(file);
  if (item.kind!=='attachment' || !Number.isSafeInteger(maxBytes) || item.size>maxBytes) throw invalid();
  const size=item.size;
  const stream=await client.download('/cards/'+issue.id+'/attachments/'+file.id+'/download/'+downloadName(file),Math.max(1,size));
  async function* verified(bytes:Readable) {
    let total=0;
    for await (const chunk of bytes) {
      total+=Buffer.byteLength(chunk as Buffer);
      if (total>size) throw invalid();
      yield chunk as Buffer;
    }
    if (total!==size) throw new SourceFailure('retry');
  }
  return Readable.from(verified(stream),{objectMode:false});
}
