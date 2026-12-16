import {z} from 'zod';
import {SourceFailure,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceProject,type SourceRenderContext,type SourceValue} from '../project-source';
import {type AsanaClient,asanaRecords,gid,label,present,userShape} from './asana-http';
import {convertAsanaText} from './asana-html';
import {asanaFieldValues,customFieldValues,doneStatus,fieldValueOptions,openStatus,priorityValue,taskType} from './asana-environment';
import {count,read,timestamp} from './source-http';

const reference=z.object({gid});
const named=reference.extend({name:z.string().nullish()});
const membership=z.object({project:named,section:named.nullish()});
const taskShape=z.object({
  gid,name:z.string(),resource_subtype:z.string().nullish(),notes:z.string().nullish(),html_notes:z.string().nullish(),
  completed:z.boolean(),created_at:timestamp,modified_at:timestamp,due_on:z.string().date().nullish(),due_at:timestamp.nullish(),
  start_on:z.string().date().nullish(),assignee:userShape.nullish(),created_by:userShape.nullish(),parent:reference.nullish(),
  memberships:z.array(membership).optional(),tags:z.array(named).optional(),custom_fields:customFieldValues.optional(),
  dependencies:z.array(reference).optional(),num_subtasks:count.optional(),actual_time_minutes:z.number().nonnegative().nullish(),
});
type Task=z.infer<typeof taskShape>;
export const taskFields=['name','resource_subtype','notes','html_notes','completed','created_at','modified_at','due_on','due_at','start_on',
  'assignee.name','assignee.email','created_by.name','created_by.email','parent','memberships.project.name','memberships.section.name',
  'tags.name','dependencies','num_subtasks','actual_time_minutes',...fieldValueOptions].join(',');
const placementFields='parent,memberships.project.name';
const placementShape=z.object({gid,parent:reference.nullish(),memberships:z.array(membership).optional()});
const maxDepth=16;
// Asana task records carry no comment or attachment totals. A non-zero count asks the transfer to read the detail pages.
const unknownTotal=1;

export const issueKey=(project:SourceProject,id:string)=>project.key+'_'+id+'-1';
// Asana dates a due moment in the task's own day (due_on); writing a new day keeps that zone.
export const asanaDueDay=(task:{due_on?:string|null;due_at?:string|null})=>task.due_on??task.due_at?.slice(0,10)??null;
const identity=(project:SourceProject,id:string):SourceIssueIdentity=>({id,key:issueKey(project,id)});
const member=(task:{memberships?:z.infer<typeof membership>[]},project:SourceProject)=>
  task.memberships?.some(entry=>entry.project.gid===project.id)??false;
export type Placement={root:string|null};
type Context=SourceRenderContext & {baseUrl:string};

function labels(task:Task) {
  return [...new Set((task.tags??[]).map(tag=>label(tag.name??undefined,'').slice(0,64).trim()).filter(Boolean))].slice(0,30);
}

function status(task:Task,project:SourceProject,place:Placement):SourceValue {
  if (task.completed) return {id:doneStatus.id,name:doneStatus.name};
  const section=place.root===null?task.memberships?.find(entry=>entry.project.gid===project.id)?.section:undefined;
  return section?{id:section.gid,name:label(section.name??undefined,section.gid)}:{id:openStatus.id,name:openStatus.name};
}

export function renderTask(raw:unknown,project:SourceProject,place:Placement,context:Context):SourceIssue {
  const task=read(taskShape,raw);
  const description=convertAsanaText(task.html_notes,task.notes,context);
  const fields=task.custom_fields??[];
  const projects=(task.memberships??[]).map(entry=>({id:entry.project.gid,name:label(entry.project.name??undefined,entry.project.gid)}));
  const environment=context.environment && asanaFieldValues(fields,context.environment,{startOn:task.start_on??null,projects});
  const participants=new Map<string,SourcePerson>();
  for (const person of [task.created_by,task.assignee,...description.people,...fields.flatMap(field=>field.people_value??[])])
    if (person) participants.set(person.id,person);
  const text={text:description.text,warnings:description.warnings,...description.document&&{document:description.document}};
  return {...identity(project,task.gid),availability:'available',numbering:'sequential',...environment&&{environment},participants:[...participants.values()],
    title:label(task.name,'Untitled task'),description:text,created:task.created_at,updated:task.modified_at,
    author:task.created_by??null,creator:task.created_by??null,assignee:task.assignee??null,type:taskType(task.resource_subtype??undefined,place.root!==null),
    status:status(task,project,place),priority:priorityValue(fields),parent:place.root===null?null:identity(project,place.root),labels:labels(task),
    dueDate:asanaDueDay(task),comments:unknownTotal,attachments:unknownTotal,worklogs:task.actual_time_minutes?unknownTotal:0,
    links:(task.dependencies??[]).map(other=>({type:{id:'blocks',name:'blocks'},inward:true,other:identity(project,other.gid)}))};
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

export async function readTask(client:AsanaClient,id:string) {
  return client.get('/tasks/'+read(gid,id),{opt_fields:taskFields});
}

// Subtasks outside the project hang under their nearest ancestor that belongs to it.
export async function placeTask(client:AsanaClient,project:SourceProject,raw:unknown):Promise<Placement|null> {
  let current=read(placementShape,raw);
  for (let depth=0;depth<=maxDepth;depth++) {
    if (member(current,project)) return {root:depth?current.gid:null};
    if (!current.parent) return null;
    current=read(placementShape,await client.get('/tasks/'+current.parent.gid,{opt_fields:placementFields}));
  }
  return null;
}

export async function descendants(client:AsanaClient,project:SourceProject,root:string,context:Context,
  raw:Map<string,unknown>,places:Map<string,Placement>) {
  const items:SourceIssue[]=[],problems:{id:string;reason:string}[]=[];
  const queue=[root],seen=new Set([root]);
  while (queue.length) {
    const parent=queue.shift()!;
    const rows=await client.all('/tasks/'+parent+'/subtasks',{opt_fields:taskFields});
    const parsed=asanaRecords(rows,value=>{
      const task=read(taskShape.pick({gid:true,memberships:true,num_subtasks:true}),value);
      if (seen.has(task.gid)) throw new SourceFailure('invalid-response');
      seen.add(task.gid);
      if (member(task,project)) return null;
      if (task.num_subtasks) queue.push(task.gid);
      const issue=renderTask(value,project,{root},context);
      raw.set(task.gid,value);
      places.set(task.gid,{root});
      return issue;
    });
    items.push(...parsed.items.filter(present));
    problems.push(...parsed.problems);
  }
  return {items,problems};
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
export async function readPlacedTask(client:AsanaClient,project:SourceProject,id:string,context:Context):Promise<PlacedTask> {
  const missing:PlacedTask={issue:{...identity(project,id),availability:'unavailable'},place:null};
  let raw:unknown;
  try {raw=await readTask(client,id);}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return missing;
    throw error;
  }
  const place=await placeTask(client,project,raw);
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
