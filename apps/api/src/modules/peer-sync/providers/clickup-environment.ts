import {plainTextDocument} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceComponent,SourceEnvironment,SourceField,SourceFieldKind,SourceFieldValue,SourceStatus,SourceType} from '../project-environment';
import {SourceFailure,type SourceProject,type SourceValue} from '../project-source';
import {type ClickUpClient,isoTime,label,millis,numericId,read,user} from './clickup-http';
import {clickUpScope} from './clickup-spaces';
import {visibleName} from './source-people';

const list=z.object({id:numericId,name:label});
const folder=z.object({id:numericId,name:label,hidden:z.boolean().optional(),lists:z.array(list).optional()});
const status=z.object({status:z.string().trim().min(1).max(255),type:z.string().optional()});
const option=z.object({id:z.string().min(1).max(255),name:z.string().optional(),label:z.string().optional(),orderindex:z.number().int().optional()});
const field=z.object({id:z.string().min(1).max(255),name:label,type:z.string(),
  type_config:z.object({options:z.array(option).optional()}).passthrough().optional()});
const customItem=z.object({id:z.number().int().nonnegative(),name:label});

export const subtaskType:SourceType={id:'subtask',name:'Subtask',level:'subtask'};
const builtInTypes:SourceType[]=[{id:'0',name:'Task',level:'standard'},{id:'1',name:'Milestone',level:'standard'}];
const kinds=new Map<string,SourceFieldKind>(Object.entries({
  short_text:'text',email:'text',phone:'text',text:'paragraph',number:'number',currency:'number',emoji:'number',
  date:'datetime',drop_down:'single',labels:'multiple',users:'people',url:'url',
}));

export const clickUpStatusId=(name:string)=>name.trim().toLowerCase();
export function clickUpStatusCategory(type:string|undefined):SourceStatus['category'] {
  return type==='open'?'todo':type==='done'||type==='closed'?'done':'in-progress';
}
export const clickUpTypeId=(customItem:number|null|undefined)=>String(customItem??0);

async function spaceLists(client:ClickUpClient,space:string):Promise<{id:string,name:string,folder?:string}[]> {
  const folders=read(z.object({folders:z.array(folder)}),await client.get('/space/'+space+'/folder',{archived:false})).folders;
  const loose=read(z.object({lists:z.array(list)}),await client.get('/space/'+space+'/list',{archived:false})).lists;
  return [...folders.flatMap(group=>(group.lists??[]).map(row=>({...row,folder:group.hidden?undefined:group.name}))),...loose];
}

async function customTypes(client:ClickUpClient,team:string) {
  try {
    return read(z.object({custom_items:z.array(customItem)}),await client.get('/team/'+team+'/custom_item')).custom_items;
  } catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return [];
    throw error;
  }
}

function sourceField(raw:z.infer<typeof field>):SourceField {
  const kind=kinds.get(raw.type)??'unknown';
  const options=raw.type_config?.options && [...raw.type_config.options].sort((a,b)=>(a.orderindex??0)-(b.orderindex??0)).flatMap(row=>{
    const name=(raw.type==='labels'?row.label:row.name)?.trim();
    return name?[{id:row.id,name}]:[];
  });
  return {id:raw.id,name:raw.name,kind,global:false,...raw.type==='users'&&{multiple:true},...options?.length&&kind!=='unknown'&&{options}};
}

export async function clickUpEnvironment(client:ClickUpClient,project:SourceProject):Promise<SourceEnvironment> {
  const {team,space}=clickUpScope(project);
  const lists=await spaceLists(client,space);
  const statuses=new Map<string,SourceStatus>(),fields=new Map<string,SourceField>();
  for (const row of lists) {
    const detail=read(z.object({statuses:z.array(status)}),await client.get('/list/'+row.id));
    for (const entry of detail.statuses) {
      const id=clickUpStatusId(entry.status);
      if (!statuses.has(id)) statuses.set(id,{id,name:entry.status,category:clickUpStatusCategory(entry.type)});
    }
    for (const entry of read(z.object({fields:z.array(field)}),await client.get('/list/'+row.id+'/field')).fields)
      if (!fields.has(entry.id)) fields.set(entry.id,sourceField(entry));
  }
  const types=new Map(builtInTypes.map(type=>[type.id,type]));
  for (const item of await customTypes(client,team)) types.set(String(item.id),{id:String(item.id),name:item.name,level:'standard'});
  const components:SourceComponent[]=lists.map(row=>({id:row.id,name:row.folder?row.folder+' / '+row.name:row.name}));
  return {statuses:[...statuses.values()],types:[...types.values(),subtaskType],fields:[...fields.values()],components};
}

const record=(value:unknown):Record<string,unknown>=>typeof value==='object' && value!==null && !Array.isArray(value)?value as Record<string,unknown>:{};
const safeText=(value:string)=>value.replace(/[\0\p{Cs}]/gu,'�');

function display(value:unknown):string|undefined {
  if (value===null || value===undefined) return;
  if (typeof value==='string') return safeText(value);
  if (typeof value==='number' || typeof value==='boolean') return String(value);
  if (Array.isArray(value)) return value.map(display).filter(Boolean).join(', ')||undefined;
  const row=record(value);
  for (const key of ['formatted_address','name','username','label','percent_complete','value']) {
    const text=display(row[key]);
    if (text) return key==='username'?visibleName(display(row.id)??'…',text):text;
  }
}

// https://developer.clickup.com/docs/customfields: a drop_down value is the orderindex of the option, which keeps gaps left by deleted options.
function dropDownOption(definition:SourceField,row:Record<string,unknown>,raw:unknown):SourceValue|undefined {
  const options=definition.options??[];
  const byId=options.find(o=>o.id===raw);
  if (byId) return byId;
  const index=typeof raw==='number'?raw:typeof raw==='string' && /^\d+$/u.test(raw)?Number(raw):undefined;
  const listed=z.array(option).safeParse(record(row.type_config).options);
  const chosen=listed.success?listed.data.find(o=>o.orderindex===index):undefined;
  return chosen && options.find(o=>o.id===chosen.id);
}

function fieldValue(definition:SourceField,raw:unknown,row:Record<string,unknown>):SourceFieldValue|undefined {
  if (raw===null || raw==='') return null;
  switch (definition.kind) {
    case 'text':case 'url':return typeof raw==='string'?safeText(raw):undefined;
    case 'paragraph':{
      if (typeof raw!=='string') return;
      const text=safeText(raw);
      return {text,document:plainTextDocument(text),warnings:[]};
    }
    case 'number':{
      const value=typeof raw==='number'?raw:typeof raw==='string' && raw.trim()?Number(raw):NaN;
      return Number.isFinite(value)?value:undefined;
    }
    case 'datetime':{
      const parsed=millis.safeParse(raw);
      return parsed.success?isoTime(parsed.data):undefined;
    }
    case 'single':return dropDownOption(definition,row,raw);
    case 'multiple':{
      if (!Array.isArray(raw)) return;
      const options=new Map((definition.options??[]).map(o=>[o.id,o]));
      return raw.flatMap(id=>typeof id==='string' && options.has(id)?[options.get(id)!]:[]);
    }
    case 'people':{
      if (!Array.isArray(raw)) return;
      return raw.flatMap(row=>{const parsed=user.safeParse(row);return parsed.success?[parsed.data]:[];});
    }
    default:return display(raw);
  }
}

export function clickUpFieldValues(customFields:readonly unknown[],environment:SourceEnvironment) {
  const definitions=new Map(environment.fields?.map(definition=>[definition.id,definition]));
  const fields:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const raw of customFields) {
    const row=record(raw);
    const definition=typeof row.id==='string'?definitions.get(row.id):undefined;
    if (!definition || !Object.hasOwn(row,'value')) continue;
    const value=fieldValue(definition,row.value,row);
    if (value!==undefined) fields[definition.id]=value;
  }
  return fields;
}
