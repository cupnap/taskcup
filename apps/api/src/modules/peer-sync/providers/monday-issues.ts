import {emptyDocument} from '@taskcup/shared';
import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type RecordProblem,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceRenderContext} from '../project-source';
import {itemType,subitemPrefix,subitemType,type MondayBoard} from './monday-board';
import {mondayRoles,type MondayBoardLayout,type MondayRoles} from './monday-columns';
import type {MondayClient} from './monday-http';
import {mondayItemKey} from './monday-keys';
import {item,itemFields,mondayId,readFields,readItem,type MondayItem,type MondayValue} from './monday-shapes';
import {dateValue,longText,mondayFieldValues,person,personIds,plainText,statusLabel,tagNames,type People} from './monday-values';
import {mondayPeople} from './monday-people';
import {invalid,read} from './source-http';

const pageSize=25;
// Items are checked one by one: one the schema rejects is reported without holding back the rest of the board.
const page=z.object({cursor:z.string().min(1).max(8192).nullable(),items:z.array(z.unknown()).max(pageSize)});
const parentItem=item.extend({subitems:z.array(z.unknown()).nullish()});
const childItem=item.omit({subitems:true});
const first=z.object({boards:z.array(z.object({items_page:page}).nullable()).max(1)});
const next=z.object({next_items_page:page});
const token=z.object({board:mondayId,cursor:z.string().min(1).max(8192)}).strict();

function layoutFor(board:MondayBoard,values:readonly MondayValue[],subitem:boolean):MondayBoardLayout {
  if (!subitem) return board.main;
  if (board.sub) return board.sub;
  const columns=values.map(value=>({id:value.id,title:'',type:value.type}));
  return {columns,roles:mondayRoles(columns),prefix:subitemPrefix};
}

function title(name:string,id:string) {
  const text=Array.from(name.replace(/[\0\p{Cc}\p{Cs}]/gu,' ').trim()).slice(0,255).join('').trim();
  return text||'#'+id;
}

const byCreation=(a:MondayItem,b:MondayItem)=>Date.parse(a.created_at)-Date.parse(b.created_at) || a.id.length-b.id.length || (a.id<b.id?-1:1);

function latest(...times:(string|null|undefined)[]) {
  return new Date(Math.max(...times.flatMap(time=>time?[Date.parse(time)]:[]))).toISOString();
}

export function renderMondayItem(row:MondayItem,board:MondayBoard,people:People,context:SourceRenderContext):SourceIssue {
  const subitem=row.parent!==undefined;
  const layout=layoutFor(board,row.column_values,subitem);
  const values=new Map(row.column_values.map(value=>[value.id,value]));
  const role=(name:keyof MondayRoles)=>{const id=layout.roles[name];return id?values.get(id):undefined;};
  const status=statusLabel(role('status')),priority=statusLabel(role('priority'));
  const assignee=personIds(role('assignee'))[0];
  const described=role('description');
  const participants=new Map<string,SourcePerson>();
  if (row.creator) participants.set(row.creator.id,row.creator);
  for (const value of row.column_values) for (const id of personIds(value)) participants.set(id,person(id,people));
  const key=(id:string)=>mondayItemKey(context.projectKey,id);
  const fields=context.environment?.fields;
  return {id:row.id,key:key(row.id),availability:'available',numbering:'sequential',title:title(row.name,row.id),
    description:described?plainText(longText(described)):{text:'',document:emptyDocument(),warnings:[]},
    created:new Date(row.created_at).toISOString(),updated:latest(row.created_at,row.updated_at,...row.updates.map(update=>update.updated_at)),
    author:row.creator??null,creator:row.creator??null,assignee:assignee?person(assignee,people):null,
    type:subitem?subitemType:itemType,status:status?{id:layout.prefix+status.id,name:status.name}:{id:layout.prefix+'none',name:'No status'},
    priority:priority??null,parent:row.parent?{id:row.parent,key:key(row.parent)}:null,labels:tagNames(role('labels')),
    ...layout.roles.due?{dueDate:dateValue(role('due'))??null}:{},
    comments:row.updates.length,attachments:row.assets.length,worklogs:0,links:[],participants:[...participants.values()],
    ...fields && {environment:{fields:mondayFieldValues(fields,row.column_values,people,layout.prefix,subitem?undefined:row.group)}}};
}

async function renderPage(client:MondayClient,board:MondayBoard,rows:MondayItem[],context:SourceRenderContext) {
  const known=new Map<string,SourcePerson>();
  for (const row of rows) if (row.creator) known.set(row.creator.id,row.creator);
  const wanted=[...new Set(rows.flatMap(row=>row.column_values.flatMap(personIds)))].filter(id=>!known.has(id));
  for (const found of await mondayPeople(client,wanted)) known.set(found.id,found);
  return parseRecords(rows,row=>renderMondayItem(row as MondayItem,board,known,context));
}

function pageRows(raw:unknown[]) {
  const rows:MondayItem[]=[],problems:RecordProblem[]=[];
  const parents=parseRecords(raw,value=>read(parentItem,value));
  problems.push(...parents.problems);
  for (const {subitems,...parent} of parents.items) {
    const children=parseRecords(subitems??[],value=>({...read(childItem,value),parent:parent.id}));
    problems.push(...children.problems);
    rows.push(parent,...children.items.sort(byCreation));
  }
  return {rows,problems};
}

function continuation(text:string,board:string) {
  try {
    const parsed=token.parse(JSON.parse(text));
    if (parsed.board===board) return parsed.cursor;
  } catch { /* An expired or foreign checkpoint restarts the scan. */ }
  throw new SourceFailure('invalid-cursor');
}

export async function mondayIssues(client:MondayClient,board:MondayBoard,cursor:SourceCheckpoint,context:SourceRenderContext) {
  const saved=cursor.page===null?null:continuation(cursor.page,board.id);
  const result=saved===null
    ?(await client.query(first,`query TaskcupItems($board: [ID!], $limit: Int!) {
      boards(ids: $board) {
        items_page(limit: $limit, query_params: {order_by: [{column_id: "__creation_log__", direction: asc}]}) { cursor items { ${itemFields} } }
      }
    }`,{board:[board.id],limit:pageSize})).boards[0]?.items_page
    :(await client.query(next,`query TaskcupMoreItems($cursor: String!, $limit: Int!) {
      next_items_page(cursor: $cursor, limit: $limit) { cursor items { ${itemFields} } }
    }`,{cursor:saved,limit:pageSize},true)).next_items_page;
  if (!result) throw new SourceFailure('unavailable');
  if (result.cursor!==null && result.cursor===saved) throw invalid();
  const {rows,problems}=pageRows(result.items);
  const rendered=await renderPage(client,board,rows,context);
  problems.push(...rendered.problems);
  return {items:rendered.items,...problems.length&&{problems},watermark:null,
    next:result.cursor===null?null:JSON.stringify({board:board.id,cursor:result.cursor})};
}

export async function readMondayItem(client:MondayClient,board:MondayBoard,issue:SourceIssueIdentity,context:SourceRenderContext) {
  const id=read(mondayId,issue.id);
  const data=await client.query(z.object({items:z.array(readItem).max(1)}),`query TaskcupItem($ids: [ID!]) {
    items(ids: $ids, limit: 1) { ${readFields} }
  }`,{ids:[id]});
  const found=data.items[0];
  if (!found || found.id!==id || (found.state && found.state!=='active')) throw new SourceFailure('unavailable');
  const own=found.board?.id===board.id,child=found.parent_item?.board?.id===board.id;
  if (!own && !child) throw new SourceFailure('unavailable');
  const [rendered]=(await renderPage(client,board,[{...found,...child && !own && {parent:found.parent_item!.id}}],context)).items;
  if (!rendered) throw invalid();
  return rendered;
}
