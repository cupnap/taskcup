import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldKind,SourceFieldValue,SourceIssueEnvironment,SourceStatus,SourceType} from '../project-environment';
import type {SourceValue} from '../project-source';
import {type AsanaClient,gid,label,userShape} from './asana-http';
import {read} from './source-http';

export const subtaskType:SourceType={id:'subtask',name:'Subtask',level:'subtask'};
const taskTypes:SourceType[]=[{id:'default_task',name:'Task',level:'standard'},{id:'milestone',name:'Milestone',level:'standard'},
  {id:'approval',name:'Approval',level:'standard'}];
export const openStatus:SourceStatus={id:'incomplete',name:'To Do',category:'todo'};
export const doneStatus:SourceStatus={id:'completed',name:'Done',category:'done'};
export const startField='start_on',projectsField='projects';
const priorityName=/^(?:priority|приоритет)$/iu;

export function taskType(subtype:string|undefined,subtask:boolean):SourceValue {
  const type=subtask?subtaskType:taskTypes.find(entry=>entry.id===subtype)??taskTypes[0]!;
  return {id:type.id,name:type.name};
}

const kinds=new Map<string,SourceFieldKind>([['text','text'],['number','number'],['enum','single'],['multi_enum','multiple'],
  ['date','date'],['people','people']]);
const option=z.object({gid,name:z.string(),enabled:z.boolean().optional()});
const definition=z.object({gid,name:z.string(),resource_subtype:z.string().nullish(),enum_options:z.array(option).nullish()});
const setting=z.object({custom_field:definition});
const section=z.object({gid,name:z.string()});
const settingFields=['name','resource_subtype','enum_options.name','enum_options.enabled'].map(field=>'custom_field.'+field).join(',');

export const isPriority=(field:{name:string;resource_subtype?:string|null})=>field.resource_subtype==='enum' && priorityName.test(field.name.trim());

export async function asanaEnvironment(client:AsanaClient,project:{id:string}):Promise<SourceEnvironment> {
  const id=read(gid,project.id);
  const sections=(await client.all('/projects/'+id+'/sections',{opt_fields:'name'})).map(raw=>read(section,raw));
  const settings=(await client.all('/projects/'+id+'/custom_field_settings',{opt_fields:settingFields})).map(raw=>read(setting,raw).custom_field);
  const fields:SourceField[]=settings.filter(field=>!isPriority(field)).map(field=>{
    const kind=kinds.get(field.resource_subtype??'')??'unknown';
    return {id:field.gid,name:label(field.name,field.gid),kind,global:true,
      ...(kind==='multiple' || kind==='people')&&{multiple:true},
      ...field.enum_options&&{options:field.enum_options.map(value=>({id:value.gid,name:label(value.name,value.gid)}))}};
  });
  fields.push({id:startField,name:'Start date',kind:'date',global:false},{id:projectsField,name:'Projects',kind:'project',multiple:true,global:false});
  const statuses:SourceStatus[]=[...sections.map(entry=>({id:entry.gid,name:label(entry.name,entry.gid),category:'todo' as const})),openStatus,doneStatus];
  return {types:[...taskTypes,subtaskType],statuses,fields};
}

const enumValue=z.object({gid,name:z.string()}).transform(value=>({id:value.gid,name:label(value.name,value.gid)}));
const fieldValue=z.object({gid,name:z.string(),resource_subtype:z.string().nullish(),text_value:z.string().nullish(),number_value:z.number().nullish(),
  enum_value:enumValue.nullish(),multi_enum_values:z.array(enumValue).nullish(),date_value:z.object({date:z.string().date()}).nullish(),
  people_value:z.array(userShape).nullish(),display_value:z.string().nullish()});
export type AsanaFieldValue=z.infer<typeof fieldValue>;
export const customFieldValues=z.array(z.unknown()).transform(values=>values.flatMap(raw=>{
  const parsed=fieldValue.safeParse(raw);
  return parsed.success?[parsed.data]:[];
}));
export const fieldValueOptions=['name','resource_subtype','text_value','number_value','enum_value.name','multi_enum_values.name','date_value',
  'people_value.name','people_value.email','display_value'].map(field=>'custom_fields.'+field);

function value(field:AsanaFieldValue):SourceFieldValue {
  switch (field.resource_subtype) {
    case 'text':return field.text_value??null;
    case 'number':return field.number_value??null;
    case 'enum':return field.enum_value??null;
    case 'multi_enum':return field.multi_enum_values??[];
    case 'date':return field.date_value?.date??null;
    case 'people':return field.people_value??[];
    default:return field.display_value??null;
  }
}

export function priorityValue(fields:AsanaFieldValue[]) {
  return fields.find(isPriority)?.enum_value??null;
}

// Without the list of values the fields of the project are unread, which is not the same as empty.
export function asanaFieldValues(fields:AsanaFieldValue[]|null|undefined,environment:SourceEnvironment,extra:{startOn:string|null;projects:SourceValue[]}):SourceIssueEnvironment {
  const known=new Set(environment.fields?.map(field=>field.id));
  const values:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const field of fields??[]) if (known.has(field.gid) && !isPriority(field)) values[field.gid]=value(field);
  if (known.has(startField)) values[startField]=extra.startOn;
  if (known.has(projectsField)) values[projectsField]=extra.projects;
  return {fields:values,...!fields&&{unread:[...known].filter(id=>!Object.hasOwn(values,id))}};
}
