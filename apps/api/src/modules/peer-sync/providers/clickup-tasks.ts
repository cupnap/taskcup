import {clipCharacters} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceType} from '../project-environment';
import type {SourceIssue,SourcePerson,SourceProject,SourceRenderContext} from '../project-source';
import {invalid,isoTime,millis,nullableMillis,numericId,read,taskId,user} from './clickup-http';
import {clickUpFieldValues,clickUpStatusId,clickUpTypeId,subtaskType} from './clickup-environment';
import {clickUpIssueKey,clickUpScope} from './clickup-spaces';
import {checklistBlocks,clickUpDescription} from './clickup-text';
import {framedPairText} from './writeback-text';

const checklistItem=z.object({id:z.string().min(1).max(255),name:z.string(),orderindex:z.number(),resolved:z.boolean()});
const checklist=z.object({id:z.string().min(1).max(255),name:z.string(),orderindex:z.number(),items:z.array(checklistItem)});
export const taskShape=z.object({
  id:taskId,name:z.string(),text_content:z.string().nullish(),description:z.string().nullish(),markdown_description:z.string().optional(),
  status:z.object({status:z.string().trim().min(1).max(255),type:z.string().optional()}),custom_item_id:z.number().int().nonnegative().nullish(),
  date_created:millis,date_updated:millis,archived:z.boolean().optional(),creator:user.nullish(),assignees:z.array(user),
  tags:z.array(z.object({name:z.string()})),parent:taskId.nullable(),top_level_parent:taskId.nullish(),
  priority:z.object({id:z.string().min(1).max(32),priority:z.string().min(1).max(64)}).nullable(),
  due_date:nullableMillis,due_date_time:z.boolean().nullish(),time_spent:millis.nullish(),custom_fields:z.array(z.unknown()).optional(),checklists:z.array(z.unknown()).optional(),
  dependencies:z.array(z.object({task_id:taskId,depends_on:taskId})).optional(),
  linked_tasks:z.array(z.object({task_id:taskId,link_id:taskId})).optional(),
  list:z.object({id:numericId}),space:z.object({id:numericId}),
});
export type ClickUpTask=z.infer<typeof taskShape>;
type Links=Extract<SourceIssue,{availability:'available'}>['links'];

const forbidden=/[\0\p{Cs}]/gu;
const identity=(id:string)=>({id,key:clickUpIssueKey(id)});
const blocks={id:'blocks',name:'Blocks'},relates={id:'relates',name:'Relates'};

function title(name:string) {
  const text=clipCharacters(name.replace(forbidden,'�').replace(/\s+/gu,' ').trim(),255).trim();
  return text||'—';
}

function labels(tags:ClickUpTask['tags']) {
  const names=tags.map(tag=>clipCharacters(tag.name.replace(forbidden,'�').trim(),64).trim()).filter(Boolean);
  return [...new Set(names)].slice(0,30);
}

function links(task:ClickUpTask):Links {
  const result:Links=[];
  for (const dependency of task.dependencies??[]) {
    if (dependency.task_id===task.id && dependency.depends_on!==task.id) result.push({type:blocks,inward:true,other:identity(dependency.depends_on)});
    else if (dependency.depends_on===task.id && dependency.task_id!==task.id) result.push({type:blocks,inward:false,other:identity(dependency.task_id)});
  }
  for (const link of task.linked_tasks??[]) {
    const other=link.task_id===task.id?link.link_id:link.link_id===task.id?link.task_id:undefined;
    if (other && other!==task.id) result.push({type:relates,inward:other<task.id,other:identity(other)});
  }
  return result;
}

function type(task:ClickUpTask,context:SourceRenderContext):SourceType {
  if (task.parent) return subtaskType;
  const id=clickUpTypeId(task.custom_item_id);
  const known=context.environment?.types?.find(row=>row.id===id);
  return {id,name:known?.name??(id==='0'?'Task':id==='1'?'Milestone':'Custom type '+id)};
}

// The day Taskcup shows for a due moment; writing a new day keeps the zone this reading puts the moment in.
// https://developer.clickup.com/docs/general-time stores a due date without a time at 4 am local time of the person who set it.
// From UTC-10 to UTC+13 that instant plus nine hours falls on the same UTC day as the chosen date.
const allDayShift=9*60*60*1000;
export const clickUpDueDay=(due:number,allDay:boolean)=>isoTime(due+(allDay?allDayShift:0)).slice(0,10);

export function clickUpChecklists(task:ClickUpTask) {
  return read(z.array(checklist),task.checklists??[]);
}

// List responses omit checklist items. A task that has checklists is rendered from its own record.
export const needsFullRecord=(task:ClickUpTask)=>Boolean(task.checklists?.length);

export function renderTask(task:ClickUpTask,project:SourceProject,context:SourceRenderContext):SourceIssue {
  const {space}=clickUpScope(project);
  if (task.space.id!==space || task.archived) return {...identity(task.id),availability:'unavailable'};
  const checklists=clickUpChecklists(task);
  // Checklists take part in the comparison: an item ticked in ClickUp is a change of the Taskcup description.
  const description={...clickUpDescription(task.markdown_description,task.description??task.text_content,checklists),
    pairText:framedPairText(task.markdown_description??task.description??task.text_content??'',[],checklistBlocks(checklists))};
  const parentId=task.parent?task.top_level_parent??task.parent:null;
  if (task.parent && parentId!==task.parent) description.warnings=[...description.warnings,'nested-subtask'];
  const people=new Map<string,SourcePerson>([...task.creator?[[task.creator.id,task.creator] as const]:[],...task.assignees.map(person=>[person.id,person] as const)]);
  const environment=context.environment && {fields:clickUpFieldValues(task.custom_fields??[],context.environment),components:[task.list.id]};
  return {...identity(task.id),availability:'available',numbering:'sequential',...environment&&{environment},participants:[...people.values()],
    title:title(task.name),description,created:isoTime(task.date_created),updated:isoTime(task.date_updated),
    author:task.creator??null,creator:task.creator??null,assignee:task.assignees[0]??null,type:type(task,context),
    status:{id:clickUpStatusId(task.status.status),name:task.status.status},
    priority:task.priority?{id:task.priority.id,name:task.priority.priority}:null,parent:parentId?identity(parentId):null,
    labels:labels(task.tags),dueDate:task.due_date===null?null:clickUpDueDay(task.due_date,task.due_date_time===false),
    comments:1,attachments:1,worklogs:task.time_spent?1:0,links:links(task)};
}

export function readTask(raw:unknown) {
  const task=read(taskShape,raw);
  if (task.parent===task.id) throw invalid();
  return task;
}
