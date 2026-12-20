import {z} from 'zod';
import {previewLimit} from '../project-preview-sample';
import {SourceFailure,type SourceIssue,type SourceIssueIdentity,type SourceParent,type SourcePerson,type SourceProject,type SourceRenderContext,type SourceValue} from '../project-source';
import {type AsanaClient,asanaRecords,gid,label,present,userShape} from './asana-http';
import {convertAsanaText} from './asana-html';
import {asanaFieldValues,customFieldValues,doneStatus,fieldValueOptions,openStatus,priorityValue,taskType} from './asana-environment';
import {count,read,timestamp} from './source-http';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';
import {nestedUnder,outsideLoop} from './source-nesting';

const reference=z.object({gid});
const named=reference.extend({name:z.string().nullish()});
const membership=z.object({project:named,section:named.nullish()});
const taskShape=z.object({
  gid,name:z.string(),resource_subtype:z.string().nullish(),notes:z.string().nullish(),html_notes:z.string().nullish(),
  completed:z.boolean(),created_at:timestamp,modified_at:timestamp,due_on:z.string().date().nullish(),due_at:timestamp.nullish(),
  start_on:z.string().date().nullish(),assignee:userShape.nullish(),created_by:userShape.nullish(),parent:named.nullish(),
  memberships:z.array(membership).optional(),tags:z.array(named).optional(),custom_fields:customFieldValues.nullish(),
  dependencies:z.array(reference).optional(),num_subtasks:count.optional(),actual_time_minutes:z.number().nonnegative().nullish(),
});
type Task=z.infer<typeof taskShape>;
export const taskFields=['name','resource_subtype','notes','html_notes','completed','created_at','modified_at','due_on','due_at','start_on',
  'assignee.name','assignee.email','created_by.name','created_by.email','parent.name','memberships.project.name','memberships.section.name',
  'tags.name','dependencies','num_subtasks','actual_time_minutes',...fieldValueOptions].join(',');
const placementFields='parent.name,memberships.project.name';
const placementShape=z.object({gid,parent:named.nullish(),memberships:z.array(membership).optional()});
// Asana task records carry no comment or attachment totals. A non-zero count asks the transfer to read the detail pages.
const unknownTotal=1;

export const issueKey=(project:SourceProject,id:string)=>project.key+'_'+id+'-1';
// Asana dates a due moment in the task's own day (due_on); writing a new day keeps that zone.
export const asanaDueDay=(task:{due_on?:string|null;due_at?:string|null})=>task.due_on??task.due_at?.slice(0,10)??null;
const identity=(project:SourceProject,id:string):SourceIssueIdentity=>({id,key:issueKey(project,id)});
const member=(task:{memberships?:z.infer<typeof membership>[]},project:SourceProject)=>
  task.memberships?.some(entry=>entry.project.gid===project.id)??false;
// Where a task of the project hangs: under the topmost task of its chain that belongs to the project, or under nothing.
// A task added to the project on its own may have a parent that does not belong to it.
export type Placement={root:string|null;direct?:string;loop?:true;outside?:{gid:string;name?:string|null}};
type Context=SourceRenderContext & {baseUrl:string};

function status(task:Task,project:SourceProject):SourceValue {
  if (task.completed) return {id:doneStatus.id,name:doneStatus.name};
  const section=task.memberships?.find(entry=>entry.project.gid===project.id)?.section;
  return section?{id:section.gid,name:label(section.name??undefined,section.gid)}:{id:openStatus.id,name:openStatus.name};
}

function parentOf(project:SourceProject,{root,outside}:Placement):SourceParent|null {
  if (root!==null) return identity(project,root);
  return outside?{...identity(project,outside.gid),outside:true,...outside.name&&{title:outside.name}}:null;
}

export function renderTask(raw:unknown,project:SourceProject,place:Placement,context:Context):SourceIssue {
  const task=read(taskShape,raw);
  const description=convertAsanaText(task.html_notes,task.notes,context);
  const fields=task.custom_fields??[];
  const projects=(task.memberships??[]).map(entry=>({id:entry.project.gid,name:label(entry.project.name??undefined,entry.project.gid)}));
  const environment=context.environment && asanaFieldValues(task.custom_fields,context.environment,{startOn:task.start_on??null,projects});
  const participants=new Map<string,SourcePerson>();
  for (const person of [task.created_by,task.assignee,...description.people,...fields.flatMap(field=>field.people_value??[])])
    if (person) participants.set(person.id,person);
  const text={text:description.text,warnings:description.warnings,...description.document&&{document:description.document},...!task.html_notes&&{plain:true as const}};
  const links=(task.dependencies??[]).map(other=>({type:{id:'blocks',name:'blocks'},inward:true,other:identity(project,other.gid)}));
  const direct=place.direct===undefined?undefined:identity(project,place.direct);
  return {...identity(project,task.gid),availability:'available',numbering:'sequential',...environment&&{environment},participants:[...participants.values()],
    title:label(task.name,'Untitled task'),description:text,created:task.created_at,updated:task.modified_at,
    author:task.created_by??null,creator:task.created_by??null,assignee:task.assignee??null,type:taskType(task.resource_subtype??undefined,place.root!==null),
    status:status(task,project),priority:priorityValue(fields),
    ...place.loop?outsideLoop(task.gid,direct,links):nestedUnder(parentOf(project,place),direct,links),...sourceLabels((task.tags??[]).map(tag=>tag.name)),
    dueDate:asanaDueDay(task),comments:unknownTotal,attachments:unknownTotal,worklogs:task.actual_time_minutes?unknownTotal:0,
    ...mergeState(context,task.html_notes?{markup:'asana',text:task.html_notes}:{markup:'plain',text:task.notes??''})};
}

export async function withEmbeddedMedia(items:SourceIssue[],raw:Map<string,unknown>,places:Map<string,Placement>,project:SourceProject,context:Context) {
  const pending=items.filter(item=>item.availability==='available' && item.description.warnings.includes('unmapped-attachment'));
  if (!pending.length || !context.attachmentReferences) return items;
  const references=await context.attachmentReferences(pending.map(item=>item.id));
  return items.map(item=>{
    const known=references.get(item.id);
    if (!known?.length) return item;
    const attachments=new Map(known.map(file=>[file.reference,file.localId]));
    return renderTask(raw.get(item.id),project,places.get(item.id)!,{...context,attachments});
  });
}

async function readVisible<T>(load:()=>Promise<T>) {
  try {return await load();}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return;
    throw error;
  }
}

export async function readTask(client:AsanaClient,id:string) {
  return client.get('/tasks/'+read(gid,id),{opt_fields:taskFields});
}

// Places tasks by the chain of their parents: a subtask comes with any ancestor that belongs to the project. Known records
// save reading their ancestors. Null: neither the task nor a parent of it belongs to the project.
export function taskPlacer(client:AsanaClient,project:SourceProject,known:Iterable<unknown>=[]) {
  const nodes=new Map<string,z.infer<typeof placementShape>|null>();
  for (const raw of known) {
    const parsed=placementShape.safeParse(raw);
    if (parsed.success) nodes.set(parsed.data.gid,parsed.data);
  }
  const ancestor=async(id:string)=>{
    const saved=nodes.get(id);
    if (saved!==undefined) return saved;
    const found=await readVisible(()=>client.get('/tasks/'+id,{opt_fields:placementFields}));
    const node=found===undefined?null:read(placementShape,found);
    nodes.set(id,node);
    return node;
  };
  return async(raw:unknown):Promise<Placement|null>=>{
    const task=read(placementShape,raw),own=member(task,project),seen=new Set([task.gid]);
    let root:string|null=null,current=task;
    while (current.parent && !seen.has(current.parent.gid)) {
      const above=await ancestor(current.parent.gid);
      if (!above) break;
      seen.add(above.gid);
      if (member(above,project)) root=above.gid;
      current=above;
    }
    // The chain came back to a task it has passed: the task itself stands on its own, one below the loop hangs under its entry.
    const back=current.parent && seen.has(current.parent.gid)?current.parent.gid:undefined;
    if (own && back===task.gid) return {root:null,direct:task.parent!.gid,loop:true};
    const entry=back && nodes.get(back);
    if (entry && member(entry,project)) root=entry.gid;
    if (root!==null) return {root,direct:task.parent!.gid};
    if (!own) return null;
    return {root,...task.parent&&{outside:task.parent}};
  };
}

// Subtasks of a placed task that are not listed in the project themselves.
export async function descendants(client:AsanaClient,project:SourceProject,task:string,place:Placement,context:Context,
  raw:Map<string,unknown>,places:Map<string,Placement>) {
  const items:SourceIssue[]=[],problems:{id:string;reason:string}[]=[];
  const queue=[task],seen=new Set([task]),root=place.root??task;
  while (queue.length && !context.listOnly?.()) {
    const parent=queue.shift()!;
    const rows=await client.all('/tasks/'+parent+'/subtasks',{opt_fields:taskFields});
    const parsed=asanaRecords(rows,value=>{
      const task=read(taskShape.pick({gid:true,memberships:true,num_subtasks:true}),value);
      if (member(task,project)) return null;
      if (seen.has(task.gid)) throw new SourceFailure('invalid-response');
      seen.add(task.gid);
      if (task.num_subtasks) queue.push(task.gid);
      const below={root,direct:parent};
      const issue=renderTask(value,project,below,context);
      raw.set(task.gid,value);
      places.set(task.gid,below);
      return issue;
    });
    items.push(...parsed.items.filter(present));
    problems.push(...parsed.problems);
  }
  return {items,problems:queue.length?[...problems,previewLimit(task)]:problems};
}

// Subtasks outside the project hang under a root that has left the project; Asana reports the root only.
export async function leavingSubtasks(client:AsanaClient,project:SourceProject,root:string):Promise<SourceIssue[]> {
  const result:SourceIssue[]=[];
  const queue=[root],seen=new Set([root]);
  while (queue.length) {
    const rows=await client.all('/tasks/'+queue.shift()!+'/subtasks',{opt_fields:'memberships.project.name,num_subtasks'});
    for (const raw of rows) {
      const task=read(taskShape.pick({gid:true,memberships:true,num_subtasks:true}),raw);
      if (seen.has(task.gid) || member(task,project)) continue;
      seen.add(task.gid);
      result.push({...identity(project,task.gid),availability:'unavailable'});
      if (task.num_subtasks) queue.push(task.gid);
    }
  }
  return result;
}

type PlacedTask={issue:SourceIssue;raw?:unknown;place:Placement|null};
export async function readPlacedTask(client:AsanaClient,project:SourceProject,id:string,context:Context,
  placeTask=taskPlacer(client,project)):Promise<PlacedTask> {
  const missing:PlacedTask={issue:{...identity(project,id),availability:'unavailable'},place:null};
  const raw=await readVisible(()=>readTask(client,id));
  if (raw===undefined) return missing;
  const place=await placeTask(raw);
  return place?{issue:renderTask(raw,project,place,context),raw,place}:{...missing,raw};
}

export function taskPeople(raw:unknown) {
  const task=read(z.object({assignee:userShape.nullish(),created_by:userShape.nullish()}),raw);
  return [task.created_by,task.assignee].filter((person):person is SourcePerson=>Boolean(person));
}

export async function readTaskIssue(client:AsanaClient,project:SourceProject,id:string,context:Context) {
  const found=await readPlacedTask(client,project,id,context);
  if (!found.place) return found.issue;
  const [issue]=await withEmbeddedMedia([found.issue],new Map([[id,found.raw]]),new Map([[id,found.place]]),project,context);
  return issue!;
}
