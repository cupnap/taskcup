import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceIssuePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {type ClickUpClient,count,invalid,millis,read,taskId} from './clickup-http';
import {clickUpScope} from './clickup-spaces';
import {needsFullRecord,readTask,renderTask} from './clickup-tasks';

const pageSize=100;
// https://developer.clickup.com/docs/rate-limits allows 100 requests a minute on most plans. A call that reads more full task
// records than that would be refused on every retry, so a page is taken in parts.
const fullRecordBudget=25;
// Filtered task search may lag behind writes. Each incremental window overlaps the previous one on ClickUp's clock.
const overlapMs=15*60*1000;
// The window is Taskcup's own cursor, not a source value: an unknown direction makes the cursor invalid.
const sortOrder=z.union([z.literal('asc'),z.literal('desc')]);
const windowShape=z.object({t:count,u:count.optional(),d:sortOrder.optional(),n:count.max(100000),skip:z.array(taskId).max(pageSize),
  from:count.nullable(),until:count,project:z.string(),changes:z.boolean()}).strict();
type Window=z.infer<typeof windowShape>;
const pageShape=z.object({tasks:z.array(z.unknown()).max(pageSize),last_page:z.boolean().optional()});
const position=z.object({id:taskId,date_created:millis,date_updated:millis});

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An expired checkpoint restarts the same committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermarkTime(text:string) {
  if (!/^\d{1,15}$/u.test(text)) throw new SourceFailure('invalid-cursor');
  return Number(text);
}

const wantsFullRecord=(raw:unknown)=>{
  const parsed=readTaskSafe(raw);
  return Boolean(parsed && needsFullRecord(parsed));
};

async function fullRecords(client:ClickUpClient,rows:unknown[]) {
  const result:unknown[]=[];
  for (const raw of rows) {
    const parsed=readTaskSafe(raw);
    if (!parsed || !needsFullRecord(parsed)) {result.push(raw);continue;}
    const full=await client.get('/task/'+parsed.id,{include_markdown_description:true});
    if (readTaskSafe(full)?.id!==parsed.id) throw invalid();
    result.push(full);
  }
  return result;
}

function readTaskSafe(raw:unknown) {
  try {return readTask(raw);} catch {return undefined;}
}

async function renderTasks(client:ClickUpClient,rows:unknown[],project:SourceProject,context:SourceRenderContext) {
  const records=await fullRecords(client,rows);
  return parseRecords(records,raw=>renderTask(readTask(raw),project,context));
}

// The end of the first part of a page that fits the full-record budget, if it can be resumed by its timestamp.
function partEnd(rows:unknown[],positions:{id:string;at:number}[],skip:ReadonlySet<string>,boundary:number) {
  let wanted=0;
  for (const [index,raw] of rows.entries()) {
    if (skip.has(positions[index]!.id) || !wantsFullRecord(raw) || ++wanted<=fullRecordBudget) continue;
    return index>0 && positions[index-1]!.at!==boundary?index:undefined;
  }
}

// Keyset pages over the ordering timestamp: a task that is edited while the window is read moves forward and is never skipped.
// The documentation does not fix the order that reverse gives, so the window narrows from whichever end the page starts at.
export async function searchClickUpTasks(client:ClickUpClient,project:SourceProject,cursor:SourceCheckpoint,
  context:SourceRenderContext,changes:boolean):Promise<SourceIssuePage> {
  const {team,space}=clickUpScope(project);
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:cursor.watermark===null?null:watermarkTime(cursor.watermark);
  const until=saved?.until??await client.clock();
  const start=saved?.t??(changes && from!==null && from<=until?Math.max(0,from-overlapMs):0);
  const upper=saved?.u??until;
  const page=saved?.n??0,skip=new Set(saved?.skip);
  const field=changes?'date_updated':'date_created';
  const data=read(pageShape,await client.get('/team/'+team+'/task',{
    page,order_by:changes?'updated':'created',reverse:true,subtasks:true,include_closed:true,include_markdown_description:true,
    'space_ids[]':[space],[field+'_lt']:upper+1,...start>0&&{[field+'_gt']:start-1},
  }));
  const positions=data.tasks.map(raw=>{
    const row=read(position,raw);
    return {id:row.id,at:row[field]};
  });
  const first=positions[0]?.at??0,final=positions.at(-1)?.at??0;
  const direction=saved?.d??(first===final?undefined:first<final?'asc':'desc');
  for (const [index,row] of positions.entries()) {
    const previous=index?positions[index-1]!.at:undefined;
    if (row.at<start || row.at>upper || previous!==undefined && (direction==='desc'?row.at>previous:row.at<previous)) throw invalid();
  }
  const more=data.last_page===undefined?data.tasks.length===pageSize:!data.last_page;
  if (more && !data.tasks.length) throw invalid();
  const boundary=direction==='desc'?upper:start;
  const cut=direction?partEnd(data.tasks,positions,skip,boundary):undefined;
  const taken=cut??data.tasks.length;
  const window={from,until,project:project.id,changes,...direction&&{d:direction}};
  const resume=(at:number):Window=>({...window,t:direction==='desc'?start:at,...direction==='desc'&&{u:at},n:0,
    skip:positions.slice(0,taken).filter(row=>row.at===at).map(row=>row.id)});
  let next:Window|null=null;
  if (cut!==undefined) next=resume(positions[cut-1]!.at);
  else if (more) {
    const last=positions.at(-1)!.at;
    next=direction && last!==boundary?resume(last):{...window,t:start,...upper!==until&&{u:upper},n:page+1,skip:[...skip]};
  }
  const rows=data.tasks.slice(0,taken).filter((_,index)=>!skip.has(positions[index]!.id));
  const {items,problems}=await renderTasks(client,rows,project,context);
  return {items,...problems.length&&{problems},next:next?JSON.stringify(next):null,
    watermark:changes && next?cursor.watermark:String(until)};
}

export async function readClickUpTask(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext):Promise<SourceIssue> {
  const id=read(taskId,issue.id);
  const raw=await client.get('/task/'+id,{include_markdown_description:true});
  const row=parseRecords([raw],value=>renderTask(readTask(value),project,context)).items[0];
  if (!row || row.id!==id) throw invalid();
  return row;
}
