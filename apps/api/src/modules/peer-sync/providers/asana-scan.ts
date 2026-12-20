import {z} from 'zod';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssuePage,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import {type AsanaClient,asanaRecords,gid} from './asana-http';
import {descendants,leavingSubtasks,readPlacedTask,renderTask,taskFields,taskPeople,taskPlacer,withEmbeddedMedia,type Placement} from './asana-tasks';
import {read} from './source-http';

type Context=SourceRenderContext & {baseUrl:string};
const rootPageSize=25;
const changeBatch=25;
const listedTask=z.object({gid,parent:z.object({gid}).nullish(),num_subtasks:z.number().nullish()});
const token=z.string().min(1).max(4096);
const scanCursor=z.object({kind:z.literal('scan'),project:gid,sync:token,offset:token.nullable()}).strict();
const time=z.string().datetime({offset:true});
const changeCursor=z.object({kind:z.literal('changes'),project:gid,sync:token,since:time.optional(),pending:z.array(gid).max(1000),
  expand:z.array(gid).max(1000),more:z.boolean()}).strict();
const catchUpCursor=z.object({kind:z.literal('catch-up'),project:gid,sync:token,since:time,from:time,offset:token.nullable()}).strict();
// The watermark carries the sync token and the time it was taken. A bare token is a watermark from before the time was kept.
const watermarkShape=z.object({sync:token,since:time}).strict();
// https://developers.asana.com/reference/getevents: "Sync tokens always expire after 24 hours, but may expire sooner".
// The time a token was taken, less this margin for clock skew, bounds the catch-up through modified_since once it expires.
const clockMarginMs=15*60*1000;
const event=z.object({action:z.string().nullish(),resource:z.object({gid,resource_type:z.string()}),
  parent:z.object({gid,resource_type:z.string()}).nullish()});

function continuation<S extends z.ZodType>(schema:S,page:string,project:SourceProject):z.output<S> {
  try {
    const parsed=schema.parse(JSON.parse(page)) as z.output<S> & {project:string};
    if (parsed.project===project.id) return parsed;
  } catch { /* An expired checkpoint restarts the committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermark(sync:string,at:number) {
  return JSON.stringify({sync,since:new Date(at-clockMarginMs).toISOString()});
}

function savedWatermark(text:string|null) {
  if (text===null) return null;
  try {return watermarkShape.parse(JSON.parse(text));}
  catch {return token.safeParse(text).success?{sync:text,since:undefined}:null;}
}

// Asana answers the first events request with 412 and the token that marks the start of the snapshot.
export async function startToken(client:AsanaClient,project:SourceProject) {
  const events=await client.events(read(gid,project.id),null);
  return watermark(events.sync,events.served);
}

// The project lists its tasks, including the subtasks added to it on their own; other subtasks come with their parent.
async function projectTasks(client:AsanaClient,project:SourceProject,rows:unknown[],context:Context) {
  const raw=new Map<string,unknown>(),places=new Map<string,Placement>(),placeTask=taskPlacer(client,project,rows);
  for (const value of rows) {
    const listed=listedTask.safeParse(value);
    if (listed.success && listed.data.parent) places.set(listed.data.gid,await placeTask(value)??{root:null});
  }
  const listed=asanaRecords(rows,value=>{
    const {gid:id,num_subtasks:subtasks}=read(listedTask,value),place=places.get(id)??{root:null};
    const issue=renderTask(value,project,place,context);
    raw.set(id,value);
    places.set(id,place);
    return {issue,place,subtasks:subtasks??0};
  });
  const items:SourceIssue[]=[],problems=[...listed.problems];
  for (const {issue,place,subtasks} of listed.items) {
    items.push(issue);
    if (!subtasks) continue;
    const children=await descendants(client,project,issue.id,place,context,raw,places);
    items.push(...children.items);
    problems.push(...children.problems);
  }
  return {items,problems,raw,places};
}

export async function asanaSnapshot(client:AsanaClient,project:SourceProject,cursor:SourceCheckpoint,context:Context):Promise<SourceIssuePage> {
  const saved=cursor.page?continuation(scanCursor,cursor.page,project):null;
  const sync=saved?.sync??await startToken(client,project);
  const page=await client.page('/tasks',{project:read(gid,project.id),opt_fields:taskFields,limit:String(rootPageSize)},saved?.offset??null);
  const {items,problems,raw,places}=await projectTasks(client,project,page.data,context);
  return {items:await withEmbeddedMedia(items,raw,places,project,context),problems,watermark:sync,
    next:page.next===null?null:JSON.stringify({kind:'scan',project:project.id,sync,offset:page.next})};
}

function touchedTasks(rows:unknown[]) {
  const touched=new Map<string,boolean>();
  for (const row of rows) {
    const parsed=event.safeParse(row);
    if (!parsed.success) continue;
    const {resource,parent,action}=parsed.data;
    const task=resource.resource_type==='task'?resource.gid:parent?.resource_type==='task'?parent.gid:null;
    if (!task) continue;
    const arrived=resource.resource_type==='task' && (action==='added' || action==='undeleted');
    touched.set(task,(touched.get(task)??false) || arrived);
  }
  return touched;
}

function catchUpState(page:string,project:SourceProject) {
  try {
    const parsed=catchUpCursor.safeParse(JSON.parse(page));
    return parsed.success && parsed.data.project===project.id?parsed.data:null;
  } catch {return null;}
}

// Tasks of the project changed since the expired token was taken. A fresh token from the 412 answer covers what follows.
// The list holds neither subtask edits nor tasks that left the project, so a full snapshot follows the catch-up.
async function catchUp(client:AsanaClient,project:SourceProject,state:z.output<typeof catchUpCursor>,cursor:SourceCheckpoint,
  context:Context):Promise<SourceIssuePage> {
  const page=await client.page('/tasks',{project:read(gid,project.id),modified_since:state.since,opt_fields:taskFields,
    limit:String(rootPageSize)},state.offset);
  const {items,problems,raw,places}=await projectTasks(client,project,page.data,context);
  const finished=page.next===null;
  return {items:await withEmbeddedMedia(items,raw,places,project,context),problems,
    watermark:finished?JSON.stringify({sync:state.sync,since:state.from}):cursor.watermark,
    next:finished?null:JSON.stringify({...state,offset:page.next}),...finished&&{snapshotDue:true as const}};
}

export async function asanaChanges(client:AsanaClient,project:SourceProject,cursor:SourceCheckpoint,context:Context):Promise<SourceIssuePage> {
  const resumed=cursor.page?catchUpState(cursor.page,project):null;
  if (resumed) return catchUp(client,project,resumed,cursor,context);
  const saved=cursor.page?continuation(changeCursor,cursor.page,project):null;
  let state=saved;
  if (!state || !state.pending.length) {
    const mark=state?{sync:state.sync,since:state.since}:savedWatermark(cursor.watermark);
    if (!mark) throw new SourceFailure('invalid-cursor');
    const events=await client.events(read(gid,project.id),mark.sync);
    const since=new Date(events.served-clockMarginMs).toISOString();
    if (events.expired) {
      // Without the time of the expired token only a full scan restores the project.
      if (!mark.since) throw new SourceFailure('invalid-cursor');
      return catchUp(client,project,{kind:'catch-up',project:project.id,sync:events.sync,since:mark.since,from:since,offset:null},cursor,context);
    }
    const touched=touchedTasks(events.data);
    state={kind:'changes',project:project.id,sync:events.sync,since,pending:[...touched.keys()],
      expand:[...touched].filter(([,arrived])=>arrived).map(([id])=>id),more:events.more};
  }
  const batch=state.pending.slice(0,changeBatch),rest=state.pending.slice(changeBatch);
  const raw=new Map<string,unknown>(),places=new Map<string,Placement>(),placeTask=taskPlacer(client,project);
  const items:SourceIssue[]=[],problems:{id:string;reason:string}[]=[];
  for (const id of batch) {
    const found=await readPlacedTask(client,project,id,context,placeTask);
    items.push(found.issue);
    if (!found.place) {
      if (found.raw!==undefined) items.push(...await leavingSubtasks(client,project,id));
      continue;
    }
    raw.set(id,found.raw);
    places.set(id,found.place);
    if (state.expand.includes(id)) {
      const children=await descendants(client,project,id,found.place,context,raw,places);
      items.push(...children.items);
      problems.push(...children.problems);
    }
  }
  const finished=!rest.length && !state.more;
  return {items:await withEmbeddedMedia(items,raw,places,project,context),problems,
    watermark:finished?state.since?JSON.stringify({sync:state.sync,since:state.since}):state.sync:cursor.watermark,
    next:finished?null:JSON.stringify({...state,pending:rest,expand:state.expand.filter(id=>rest.includes(id))})};
}

export async function asanaPeople(client:AsanaClient,project:SourceProject,cursor:string|null) {
  const offset=cursor===null?null:token.safeParse(cursor);
  if (offset && !offset.success) throw new SourceFailure('invalid-cursor');
  const page=await client.page('/tasks',{project:read(gid,project.id),opt_fields:'assignee.name,assignee.email,created_by.name,created_by.email'},
    offset?.data??null);
  const people=new Map<string,SourcePerson>();
  for (const person of asanaRecords(page.data,taskPeople).items.flat()) people.set(person.id,person);
  return {items:[...people.values()],next:page.next};
}
