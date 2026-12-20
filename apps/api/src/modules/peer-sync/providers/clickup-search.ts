import {z} from 'zod';
import {listedIssueIds} from '../project-cutover';
import {parseRecords} from '../project-records';
import {SourceFailure,type InventoryPage,type InventoryProgress,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceIssuePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {type ClickUpClient,count,invalid,millis,read,taskId} from './clickup-http';
import {clickUpScope} from './clickup-spaces';
import {archivedClickUpTasks,archiveCursor,archiveStart} from './clickup-archive';
import {callRequests,meteredReader} from './clickup-budget';
import {pageSize,readSingleTask,renderTasks,takenIds,taskPage} from './clickup-records';

// Filtered task search may lag behind writes. Each incremental window overlaps the previous one on ClickUp's clock.
const overlapMs=15*60*1000;
// The window is Taskcup's own cursor, not a source value: an unknown direction makes the cursor invalid.
const sortOrder=z.union([z.literal('asc'),z.literal('desc')]);
// `t` and `u` bound the timestamps, `n` is the page inside them, `skip` the tasks of earlier windows at the bound and `done`
// the tasks already taken from this page.
const windowShape=z.object({t:count,u:count.optional(),d:sortOrder.optional(),n:count.max(100000),skip:z.array(taskId).max(pageSize),
  done:z.array(taskId).max(pageSize).optional(),
  from:count.nullable(),until:count,project:z.string(),changes:z.boolean()}).strict();
type Window=z.infer<typeof windowShape>;
const position=z.object({id:taskId,date_created:millis,date_updated:millis,archived:z.boolean().nullish()});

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

// Keyset pages over the ordering timestamp: a task that is edited while the window is read moves forward and is never skipped.
// The documentation does not fix the order that reverse gives, so the window narrows from whichever end the page starts at.
export async function searchClickUpTasks(client:ClickUpClient,project:SourceProject,cursor:SourceCheckpoint,
  context:SourceRenderContext,changes:boolean):Promise<SourceIssuePage> {
  const archive=!changes && cursor.page?archiveCursor(cursor.page,project):undefined;
  if (archive) return archivedClickUpTasks(client,project,archive,context);
  const {team,space}=clickUpScope(project);
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:cursor.watermark===null?null:watermarkTime(cursor.watermark);
  const until=saved?.until??await client.clock(),reader=meteredReader(client,callRequests);
  const start=saved?.t??(changes && from!==null && from<=until?Math.max(0,from-overlapMs):0);
  const upper=saved?.u??until;
  const page=saved?.n??0;
  const field=changes?'date_updated':'date_created';
  const data=read(taskPage,await reader.get('/team/'+team+'/task',{
    page,order_by:changes?'updated':'created',reverse:true,subtasks:true,include_closed:true,include_markdown_description:true,
    'space_ids[]':[space],[field+'_lt']:upper+1,...start>0&&{[field+'_gt']:start-1},
  }));
  const listed=parseRecords(data.tasks,raw=>{
    const row=read(position,raw);
    return {id:row.id,at:row[field],archived:row.archived??false,raw};
  });
  const rows=listed.items,first=rows[0]?.at??0,final=rows.at(-1)?.at;
  const direction=saved?.d??(final===undefined || first===final?undefined:first<final?'asc':'desc');
  for (const [index,row] of rows.entries()) {
    const previous=rows[index-1]?.at;
    if (row.at<start || row.at>upper || previous!==undefined && (direction==='desc'?row.at>previous:row.at<previous)) throw invalid();
  }
  if (data.more && !data.tasks.length) throw invalid();
  const skip=saved?.skip??[],done=saved?.done??[],passed=new Set([...skip,...done]);
  // The snapshot reads the archive in its own phase.
  const fresh=rows.filter(row=>!passed.has(row.id) && (changes || !row.archived));
  const {items,problems,definitions,consumed}=await renderTasks(reader,fresh,project,context);
  const window={from,until,project:project.id,changes,...direction&&{d:direction}},same={...window,t:start,...upper!==until&&{u:upper},skip};
  let next:Window|null=null;
  if (consumed<fresh.length) next={...same,n:page,done:takenIds(rows,done,fresh.slice(0,consumed))};
  else if (data.more) {
    const narrowed=direction && final!==undefined && final!==(direction==='desc'?upper:start);
    next=narrowed?{...window,t:direction==='desc'?start:final,...direction==='desc'&&{u:final},n:0,
      skip:rows.filter(row=>row.at===final).map(row=>row.id)}:{...same,n:page+1};
  }
  const unread=[...listed.problems,...problems];
  return {items,definitions,...unread.length&&{problems:unread},next:next?JSON.stringify(next):changes?null:archiveStart(project,until),
    watermark:changes && next?cursor.watermark:String(until)};
}

// The numbers of the tasks take one request for a hundred of them. A minute is enough to read this many pages again.
const repeatablePages=70;
// Other work of the token may leave every attempt fewer requests than the active tasks take, so attempts go on with the pages
// the last ones saved. The search tells nothing about a task that was deleted or moved in with its old dates, so a list of the
// active tasks is good only while its first page is this recent, or while it is too long to be read again in a minute.
const resumableMs=5*60_000;
const current=(pages:readonly InventoryPage[])=>pages.length>repeatablePages || (pages[0]?.age??Infinity)<resumableMs;

// The active tasks are listed first and then the archive, each from the page the last attempt saved. Once an attempt starts in
// the archive, the active tasks listed before it may have changed, so they are listed again after it, also in parts, and only
// that list counts. A task of an archived list may come both from the search and from its list.
export async function listedClickUpIssueIds(client:ClickUpClient,project:SourceProject,progress?:InventoryProgress) {
  const read=(page:string|null)=>searchClickUpTasks(client,project,{page,watermark:null},{projectKey:project.key,listOnly:()=>true},false);
  const saved=await progress?.read()??[],searched=saved.findIndex(({next})=>archiveCursor(next,project));
  if (!progress || !saved.length) return listedIssueIds(read,true,progress);
  if (searched<0) {
    if (!current(saved)) await progress.restart();
    return listedIssueIds(read,true,progress);
  }
  const later=saved.slice(searched+1),again=later.findIndex(({next})=>!archiveCursor(next,project));
  const archived=again<0?later:later.slice(0,again),archivedIds=archived.flatMap(({ids})=>ids);
  let active=again<0?[]:later.slice(again);
  const archive=again<0?await listedIssueIds(read,true,{...progress,read:async()=>[{ids:archivedIds,next:(archived.at(-1)??saved[searched]!).next}]})
    :new Set(archivedIds);
  if (active.length && !current(active)) {
    await progress.restart(saved.length-active.length);
    active=[];
  }
  const ids=await listedIssueIds(async page=>{
    const result=await read(page);
    return result.next && archiveCursor(result.next,project)?{...result,next:null}:result;
  },true,{...progress,read:async()=>active});
  if (!active.length) progress.renewed();
  return new Set([...archive,...ids]);
}

export async function readClickUpTask(client:ClickUpClient,project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext):Promise<SourceIssue> {
  const id=read(taskId,issue.id);
  const row=await readSingleTask(client,id,project,context);
  if (!row || row.id!==id) throw invalid();
  return row;
}
