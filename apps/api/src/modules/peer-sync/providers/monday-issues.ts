import {emptyDocument} from '@taskcup/shared';
import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type RecordProblem,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceRenderContext} from '../project-source';
import {itemType,subitemPrefix,subitemType,type MondayBoard} from './monday-board';
import {labels as columnLabels,mondayLayout,type MondayBoardLayout,type MondayRoles} from './monday-columns';
import type {MondayClient} from './monday-http';
import {mondayItemKey} from './monday-keys';
import {item,itemFields,mondayId,readFields,readItem,subitem as childItem,topParent,type MondayItem,type MondayValue} from './monday-shapes';
import {dateValue,longText,mondayFieldValues,person,personIds,plainText,statusLabel,tagNames,type People} from './monday-values';
import {mondayPeople} from './monday-people';
import {customFields,shareAssignees} from './source-assignees';
import {invalid,read} from './source-http';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';
import {nestedUnder} from './source-nesting';

const pageSize=25;
// Items are checked one by one: one the schema rejects is reported without holding back the rest of the board.
const page=z.object({cursor:z.string().min(1).max(8192).nullable(),items:z.array(z.unknown()).max(pageSize)});
const first=z.object({boards:z.array(z.object({items_page:page}).nullable()).max(1)});
const next=z.object({next_items_page:page});
const token=z.object({board:mondayId,cursor:z.string().min(1).max(8192)}).strict();

function layoutFor(board:MondayBoard,values:readonly MondayValue[],subitem:boolean):MondayBoardLayout {
  if (!subitem || board.multiLevel) return board.main;
  if (board.sub) return board.sub;
  const columns=values.map(value=>({id:value.id,title:'',type:value.type}));
  return mondayLayout(columns,subitemPrefix);
}

function title(name:string,id:string) {
  const text=Array.from(name.replace(/[\0\p{Cc}\p{Cs}]/gu,' ').trim()).slice(0,255).join('').trim();
  return text||'#'+id;
}

const byCreation=(a:MondayItem,b:MondayItem)=>Date.parse(a.created_at)-Date.parse(b.created_at) || a.id.length-b.id.length || (a.id<b.id?-1:1);

function latest(...times:(string|null|undefined)[]) {
  return new Date(Math.max(...times.flatMap(time=>time?[Date.parse(time)]:[]))).toISOString();
}

const readRoles=[['status','status'],['priority','priority'],['assignee','assignee'],['labels','labels'],['description','description'],
  ['dueDate','due']] as const;

export function renderMondayItem(row:MondayItem,board:MondayBoard,people:People,context:SourceRenderContext):SourceIssue {
  const {parent}=row,subitem=parent!==undefined;
  const layout=layoutFor(board,row.column_values,subitem);
  const values=new Map(row.column_values.map(value=>[value.id,value]));
  const role=(name:keyof MondayRoles)=>{const id=layout.roles[name];return id?values.get(id):undefined;};
  const labelled=(name:'status'|'priority')=>statusLabel(role(name),
    columnLabels(layout.columns.find(column=>column.id===layout.roles[name])).map(({id,label})=>({id:String(id),name:label})));
  const labels={status:labelled('status'),priority:labelled('priority')};
  const unread=readRoles.filter(([name,role])=>layout.roles[role]!==undefined && (!values.has(layout.roles[role]) ||
    (name==='status' || name==='priority') && labels[name]==='unread')).map(([name])=>name);
  const status=labels.status==='unread'?undefined:labels.status,priority=labels.priority==='unread'?undefined:labels.priority;
  const {assignee,others}=shareAssignees(personIds(role('assignee')).map(id=>person(id,people)));
  const described=role('description');
  const participants=new Map<string,SourcePerson>();
  if (row.creator) participants.set(row.creator.id,row.creator);
  for (const value of row.column_values) for (const id of personIds(value)) participants.set(id,person(id,people));
  const {due,description}=layout.roles;
  const places={...due&&{dueDate:layout.prefix+due},...description&&{description:layout.prefix+description}};
  const automatic={dueDate:layout.choices.find(column=>column.role==='dueDate')?.automatic??'',description:places.description??''};
  const identity=(id:string)=>({id,key:mondayItemKey(context.projectKey,id)});
  const fields=context.environment?.fields;
  return {...identity(row.id),availability:'available',numbering:'sequential',title:title(row.name,row.id),
    description:{...described?plainText(longText(described)):{text:'',document:emptyDocument()},warnings:[],plain:true},
    created:new Date(row.created_at).toISOString(),updated:latest(row.created_at,row.updated_at,...row.updates.map(update=>update.updated_at)),
    author:row.creator??null,creator:row.creator??null,assignee,
    type:subitem?subitemType:itemType,status:status?{id:layout.labels.status+status.id,name:status.name}:{id:layout.prefix+'none',name:'No status'},
    priority:priority?{id:layout.labels.priority+priority.id,name:priority.name}:null,...sourceLabels(tagNames(role('labels'))),
    ...parent?nestedUnder(identity(parent.id),identity(parent.direct),[]):{parent:null,links:[]},
    ...due&&values.has(due)&&{dueDate:dateValue(role('due'))??null},...unread.length&&{unread},...Object.keys(places).length&&{places},automatic,
    comments:row.updates.length,attachments:row.assets.length,worklogs:0,participants:[...participants.values()],
    ...mergeState(context,{markup:'plain',text:described?longText(described):''}),
    ...fields && {environment:{...mondayFieldValues(customFields(fields),row.column_values,people,layout.prefix,subitem?undefined:row.group),...others}}};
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
  const parents=parseRecords(raw,value=>read(item,value));
  problems.push(...parents.problems);
  for (const {subitems,...parent} of parents.items) {
    const children=parseRecords(subitems??[],value=>{
      const {parent_item,...child}=read(childItem,value);
      return {...child,parent:{id:parent.id,direct:parent_item?.id??parent.id}};
    });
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
  const {parent_item,...row}=found;
  const child=parent_item?.board?.id===board.id;
  if (found.board?.id!==board.id && !child) throw new SourceFailure('unavailable');
  const [rendered]=(await renderPage(client,board,[{...row,...child && {parent:topParent(parent_item)}}],context)).items;
  if (!rendered) throw invalid();
  return rendered;
}
