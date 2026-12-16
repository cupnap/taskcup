import type {SourceField,SourceFieldKind,SourceStatus} from '../project-environment';
import type {SourceValue} from '../project-source';
import {dropdownSettings,statusSettings,type MondayColumn,type MondayGroup} from './monday-shapes';

export type MondayRoles={status?:string;priority?:string;assignee?:string;due?:string;labels?:string;description?:string};
export type MondayBoardLayout={columns:MondayColumn[];roles:MondayRoles;prefix:string};

export const groupField='__group__';
const hidden=new Set(['name','subtasks','subitems','file','button','last_updated','creation_log','item_id','doc','direct_doc']);
const kinds:Record<string,SourceFieldKind>={text:'text',email:'text',phone:'text',link:'url',long_text:'paragraph',numbers:'number',
  rating:'number',progress:'number',auto_number:'number',date:'date',status:'single',color:'single',dropdown:'multiple',people:'people',
  multiple_person:'people',tags:'labels',checkbox:'text',timeline:'text',week:'text',hour:'text',country:'text',location:'text',
  world_clock:'text',color_picker:'text',time_tracking:'text',vote:'text'};
const titled=(pattern:RegExp,type:string)=>(column:MondayColumn)=>column.type===type && pattern.test(column.title);
const isPriority=titled(/priorit|приоритет/iu,'status');
const isDue=titled(/due|deadline|срок|дедлайн/iu,'date');
const isDescription=titled(/descri|описан/iu,'long_text');

export function mondayRoles(columns:MondayColumn[]):MondayRoles {
  const active=columns.filter(column=>!column.archived);
  const statuses=active.filter(column=>column.type==='status' && !isPriority(column));
  return {
    status:(statuses.find(column=>column.id==='status')??statuses[0])?.id,
    priority:active.find(isPriority)?.id,
    assignee:active.find(column=>column.type==='people' || column.type==='multiple_person')?.id,
    due:active.find(isDue)?.id,
    labels:active.find(column=>column.type==='tags')?.id,
    description:active.find(isDescription)?.id,
  };
}

function labels(column:MondayColumn|undefined):{id:number;label:string;is_done?:boolean|null}[] {
  const status=statusSettings.safeParse(column?.settings);
  if (status.success) return status.data.labels;
  const dropdown=dropdownSettings.safeParse(column?.settings);
  return dropdown.success?dropdown.data.labels:[];
}

const notStarted=/not started|to ?do|backlog|planned|new|не начат|сделать|запланир|нов/iu;
export const emptyStatus=(prefix:string):SourceStatus=>({id:prefix+'none',name:'No status',category:'todo'});
export function mondayStatuses(layout:MondayBoardLayout):SourceStatus[] {
  const column=layout.columns.find(entry=>entry.id===layout.roles.status);
  return [emptyStatus(layout.prefix),...labels(column).map(({id,label,is_done})=>({id:layout.prefix+id,name:label.trim()||String(id),
    category:is_done?'done' as const:notStarted.test(label)?'todo' as const:'in-progress' as const}))];
}

export function mondayFields(layout:MondayBoardLayout,suffix:string,groups?:MondayGroup[]):SourceField[] {
  const roles=new Set(Object.values(layout.roles));
  const fields:SourceField[]=layout.columns.filter(column=>!column.archived && !hidden.has(column.type) && !roles.has(column.id)).map(column=>{
    const kind=kinds[column.type]??'unknown';
    const options=kind==='single' || kind==='multiple'?labels(column).map(({id,label}):SourceValue=>({id:String(id),name:label})):undefined;
    return {id:layout.prefix+column.id,name:column.title+suffix,kind,global:false,
      ...(kind==='people' || kind==='multiple') && {multiple:true},...options?.length && {options}};
  });
  if (groups) fields.unshift({id:groupField,name:'Group',kind:'single',global:false,
    options:groups.filter(entry=>!entry.deleted).map(({id,title})=>({id,name:title}))});
  return fields;
}
