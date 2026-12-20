import {clipCharacters} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceType} from '../project-environment';
import type {SourceIssue,SourcePerson,SourceProject,SourceRenderContext} from '../project-source';
import {isoTime,label,millis,nullableMillis,numericId,read,taskId,user} from './clickup-http';
import {clickUpFieldValues,clickUpStatusId,clickUpTypeId,subtaskType} from './clickup-environment';
import {clickUpIssueKey,clickUpScope} from './clickup-spaces';
import {checklistBlocks,clickUpDescription} from './clickup-text';
import {customFields,shareAssignees} from './source-assignees';
import {framedPairText,mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';
import {nestedUnder,outsideLoop} from './source-nesting';

const checklistItem=z.object({id:z.string().min(1).max(255),name:z.string(),orderindex:z.number(),resolved:z.boolean()});
const checklist=z.object({id:z.string().min(1).max(255),name:z.string(),orderindex:z.number(),items:z.array(checklistItem)});
export const taskShape=z.object({
  id:taskId,name:z.string(),text_content:z.string().nullish(),description:z.string().nullish(),markdown_description:z.string().optional(),
  status:z.object({status:z.string().trim().min(1).max(255),type:z.string().optional()}),custom_item_id:z.number().int().nonnegative().nullish(),
  date_created:millis,date_updated:millis,archived:z.boolean().nullish(),creator:user.nullish(),assignees:z.array(user),
  tags:z.array(z.object({name:z.string()})),parent:taskId.nullable(),top_level_parent:taskId.nullish(),
  priority:z.object({id:z.string().min(1).max(32),priority:z.string().min(1).max(64)}).nullable(),
  due_date:nullableMillis,due_date_time:z.boolean().nullish(),time_spent:millis.nullish(),custom_fields:z.array(z.unknown()).nullish(),checklists:z.array(z.unknown()).optional(),
  dependencies:z.array(z.object({task_id:taskId,depends_on:taskId})).optional(),
  linked_tasks:z.array(z.object({task_id:taskId,link_id:taskId})).optional(),
  list:z.object({id:numericId,name:label.optional().catch(undefined)}),
  folder:z.object({name:label,hidden:z.boolean().optional()}).nullish().catch(undefined),space:z.object({id:numericId}),
});
export type ClickUpTask=z.infer<typeof taskShape>;
type Links=Extract<SourceIssue,{availability:'available'}>['links'];

// Taskcup freezes an archived issue and stops its synchronization, so an archived task stays in work with its own status and
// this label, the first one: it must not fall over the limit of labels.
const archivedLabel='archived';
const forbidden=/[\0\p{Cs}]/gu;
const identity=(id:string)=>({id,key:clickUpIssueKey(id)});
const blocks={id:'blocks',name:'Blocks'},relates={id:'relates',name:'Relates'};

function title(name:string) {
  const text=clipCharacters(name.replace(forbidden,'�').replace(/\s+/gu,' ').trim(),255).trim();
  return text||'—';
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

// List responses omit checklist items. A task that has checklists is rendered from its own record, as is a subtask listed
// without the top of its chain.
export const needsFullRecord=(task:ClickUpTask)=>Boolean(task.checklists?.length || task.parent && !task.top_level_parent);

export function renderTask(task:ClickUpTask,project:SourceProject,context:SourceRenderContext):SourceIssue {
  const {space}=clickUpScope(project);
  if (task.space.id!==space) return {...identity(task.id),availability:'unavailable'};
  const checklists=clickUpChecklists(task);
  // Checklists take part in the comparison: an item ticked in ClickUp is a change of the Taskcup description.
  const description={...clickUpDescription(task.markdown_description,task.description??task.text_content,checklists),
    pairText:framedPairText(task.markdown_description??task.description??task.text_content??'',[],checklistBlocks(checklists)),
    ...task.markdown_description==null&&{plain:true as const}};
  const direct=task.parent?identity(task.parent):undefined;
  const loop=task.parent===task.id || direct && task.top_level_parent===task.id;
  const top=direct && !loop?identity(task.top_level_parent??direct.id):null;
  const ownType=type(task,context);
  const people=new Map<string,SourcePerson>([...task.creator?[[task.creator.id,task.creator] as const]:[],...task.assignees.map(person=>[person.id,person] as const)]);
  const {assignee,others}=shareAssignees(task.assignees);
  const environment=context.environment && {fields:clickUpFieldValues(task.custom_fields??[],context.environment),components:[task.list.id],
    ...!task.custom_fields&&{unread:customFields(context.environment.fields).map(field=>field.id)},...others};
  return {...identity(task.id),availability:'available',numbering:'sequential',...environment&&{environment},participants:[...people.values()],
    title:title(task.name),description,created:isoTime(task.date_created),updated:isoTime(task.date_updated),
    author:task.creator??null,creator:task.creator??null,assignee,...top?{type:subtaskType,topLevelType:ownType}:{type:ownType},
    status:{id:clickUpStatusId(task.status.status),name:task.status.status},
    priority:task.priority?{id:task.priority.id,name:task.priority.priority}:null,...loop?outsideLoop(task.id,direct,links(task)):nestedUnder(top,direct,links(task)),
    ...sourceLabels([...task.archived?[archivedLabel]:[],...task.tags.map(tag=>tag.name)]),dueDate:task.due_date===null?null:clickUpDueDay(task.due_date,task.due_date_time===false),
    comments:1,attachments:1,worklogs:task.time_spent?1:0,...mergeState(context,task.markdown_description==null
      ?{markup:'plain',text:task.description??task.text_content??''}
      :{markup:'markdown',text:task.markdown_description,document:clickUpDescription(task.markdown_description,null,[]).document})};
}

export function readTask(raw:unknown) {
  return read(taskShape,raw);
}
