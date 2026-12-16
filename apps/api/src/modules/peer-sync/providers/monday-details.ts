import {z} from 'zod';
import {SourceFailure,type SourceIssueIdentity,type SourceItem,type SourcePage} from '../project-source';
import type {MondayBoard} from './monday-board';
import type {MondayClient} from './monday-http';
import {mondayHtmlText} from './monday-html';
import {asset,assetFields,mondayId,update,updateFields,type MondayUpdate} from './monday-shapes';
import {invalid,read} from './source-http';

const updatesPerPage=25;
const owner=z.object({id:mondayId,state:z.string().max(32).nullish(),board:z.object({id:mondayId}).nullish(),
  parent_item:z.object({board:z.object({id:mondayId}).nullish()}).nullish()});
const updates=z.object({items:z.array(owner.extend({updates:z.array(update.extend({replies:z.array(update).nullish()}))})).max(1)});
const files=z.object({items:z.array(owner.extend({assets:z.array(asset.extend({public_url:z.string().max(4096).optional()}).nullable())})).max(1)});
const mediaTypes:Record<string,string>={pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',
  svg:'image/svg+xml',txt:'text/plain',csv:'text/csv',json:'application/json',zip:'application/zip',mp4:'video/mp4',mp3:'audio/mpeg',
  doc:'application/msword',docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls:'application/vnd.ms-excel',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt:'application/vnd.ms-powerpoint',pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation'};
const ownerFields='id state board { id } parent_item { board { id } }';

function owned<T extends z.infer<typeof owner>>(board:MondayBoard,id:string,rows:T[]) {
  const row=rows[0];
  if (!row || row.id!==id || (row.state && row.state!=='active') ||
    row.board?.id!==board.id && row.parent_item?.board?.id!==board.id) throw new SourceFailure('unavailable');
  return row;
}

function comment(row:MondayUpdate):SourceItem {
  return {kind:'comment',id:row.id,author:row.creator??null,created:new Date(row.created_at).toISOString(),
    updated:new Date(row.updated_at??row.created_at).toISOString(),restricted:false,body:mondayHtmlText(row.body,row.text_body)};
}

function pageNumber(page:string|null) {
  if (page===null) return 1;
  if (!/^[1-9]\d{0,6}$/u.test(page)) throw new SourceFailure('invalid-cursor');
  return Number(page);
}

export async function mondayComments(client:MondayClient,board:MondayBoard,issue:SourceIssueIdentity,page:string|null):Promise<SourcePage<SourceItem>> {
  const id=read(mondayId,issue.id),number=pageNumber(page);
  const data=await client.query(updates,`query TaskcupUpdates($ids: [ID!], $page: Int!, $limit: Int!) {
    items(ids: $ids, limit: 1) { ${ownerFields} updates(limit: $limit, page: $page) { ${updateFields} replies { ${updateFields} } } }
  }`,{ids:[id],page:number,limit:updatesPerPage});
  const rows=owned(board,id,data.items).updates;
  if (rows.length>updatesPerPage) throw invalid();
  return {items:rows.flatMap(row=>[comment(row),...(row.replies??[]).map(comment)]),next:rows.length===updatesPerPage?String(number+1):null};
}

async function assets(client:MondayClient,board:MondayBoard,issue:SourceIssueIdentity,links:boolean) {
  const id=read(mondayId,issue.id);
  const data=await client.query(files,`query TaskcupAssets($ids: [ID!]) {
    items(ids: $ids, limit: 1) { ${ownerFields} assets { ${assetFields}${links?' public_url':''} } }
  }`,{ids:[id]});
  const seen=new Set<string>();
  return owned(board,id,data.items).assets.filter((row):row is NonNullable<typeof row>=>row!==null && !seen.has(row.id) && Boolean(seen.add(row.id)));
}

export async function mondayAttachments(client:MondayClient,board:MondayBoard,issue:SourceIssueIdentity):Promise<SourcePage<SourceItem>> {
  const rows=await assets(client,board,issue,false);
  return {items:rows.map(row=>{
    const created=new Date(row.created_at??0).toISOString();
    const extension=(row.file_extension??row.name.split('.').at(-1)??'').replace(/^\./u,'').toLowerCase();
    return {kind:'attachment' as const,id:row.id,name:row.name,size:row.file_size,mediaType:mediaTypes[extension]??'application/octet-stream',
      author:row.uploaded_by??null,created,updated:created};
  }),next:null};
}

export async function mondayDownload(client:MondayClient,board:MondayBoard,issue:SourceIssueIdentity,id:string,maxBytes:number) {
  const file=(await assets(client,board,issue,true)).find(row=>row.id===id);
  if (!file) throw new SourceFailure('unavailable');
  if (!Number.isSafeInteger(maxBytes) || file.file_size>maxBytes) throw invalid();
  if (!file.public_url) throw new SourceFailure('retry');
  return client.download(file.public_url,file.file_size);
}
