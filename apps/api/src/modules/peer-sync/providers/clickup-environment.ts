import {plainTextDocument} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceComponent,SourceEnvironment,SourceField,SourceFieldKind,SourceFieldValue,SourceStatus,SourceType} from '../project-environment';
import type {SourceDefinitions} from '../project-environment-definitions';
import {SourceFailure,type SourceProject,type SourceValue} from '../project-source';
import {type ClickUpClient,type ClickUpReader,isoTime,label,millis,read,user} from './clickup-http';
import {environmentRequests,meteredReader,refused,type MeteredReader} from './clickup-budget';
import {clickUpFolderLists,clickUpPlaces,clickUpScope,type ClickUpList} from './clickup-spaces';
import {otherAssigneesField} from './source-assignees';
import {visibleName} from './source-people';

const status=z.object({status:z.string().trim().min(1).max(255),type:z.string().optional()});
const statusRow=(entry:z.infer<typeof status>):SourceStatus=>({id:clickUpStatusId(entry.status),name:entry.status,category:clickUpStatusCategory(entry.type)});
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

async function customTypes(client:ClickUpReader,team:string) {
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

const listRequests=2;
// False when the source refused a request.
const allowed=(read:()=>Promise<boolean>)=>read().catch((error:unknown)=>{
  if (refused(error)) return false;
  throw error;
});

async function archivedLists(client:MeteredReader,project:SourceProject,folders:{id:string;name?:string}[]) {
  const lists:ClickUpList[]=[];
  const read=async()=>{
    if (client.left()<listRequests) return false;
    const archived=await clickUpPlaces(client,project,true);
    lists.push(...archived.lists);
    for (const folder of [...folders,...archived.folders]) {
      if (client.spent()) return false;
      lists.push(...(await clickUpFolderLists(client,folder.id,true)).map(row=>({...row,folder:folder.name})));
    }
    return true;
  };
  return {partial:!await allowed(read),lists};
}

const component=(row:ClickUpList):SourceComponent=>({id:row.id,name:row.folder?row.folder+' / '+row.name:row.name});

// Lists in use are read first. A task brings what the catalogue had no requests for, see ownDefinitions.
export async function clickUpEnvironment(source:ClickUpClient,project:SourceProject):Promise<SourceEnvironment> {
  const {team}=clickUpScope(project),client=meteredReader(source,environmentRequests);
  const active=await clickUpPlaces(client,project,false),custom=await customTypes(client,team);
  const statuses=new Map<string,SourceStatus>(),fields=new Map<string,SourceField>();
  // False when the requests ran out before the end.
  const readLists=(lists:ClickUpList[])=>allowed(async()=>{
    for (const row of lists) {
      if (client.spent() || client.left()<listRequests) return false;
      const detail=read(z.object({statuses:z.array(status)}),await client.get('/list/'+row.id));
      for (const entry of detail.statuses.map(statusRow)) if (!statuses.has(entry.id)) statuses.set(entry.id,entry);
      for (const entry of read(z.object({fields:z.array(field)}),await client.get('/list/'+row.id+'/field')).fields)
        if (!fields.has(entry.id)) fields.set(entry.id,sourceField(entry));
    }
    return true;
  });
  const whole=await readLists(active.lists);
  const archived=await archivedLists(client,project,active.folders);
  const partial=!await readLists(archived.lists) || archived.partial || !whole;
  const types=new Map(builtInTypes.map(type=>[type.id,type]));
  for (const item of custom) types.set(String(item.id),{id:String(item.id),name:item.name,level:'standard'});
  const components=new Map([...archived.lists.map(row=>({...component(row),archived:true})),...active.lists.map(component)].map(row=>[row.id,row]));
  return {statuses:[...statuses.values()],types:[...types.values(),subtaskType],fields:[otherAssigneesField,...fields.values()],components:[...components.values()],...partial&&{partial}};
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

// Each field of a task comes with its definition. It completes the catalogue, which may lack the field or its newest options.
function definitionOf(row:Record<string,unknown>,known:SourceField|undefined):SourceField|undefined {
  const parsed=field.safeParse(row);
  if (!parsed.success) return known;
  const own=sourceField(parsed.data);
  if (!known || known.kind!==own.kind) return known??own;
  const added=own.options?.filter(choice=>!known.options?.some(option=>option.id===choice.id))??[];
  return added.length?{...known,options:[...known.options??[],...added]}:known;
}

// What a task says about its own status, list and fields, where the catalogue lacks it.
export function ownDefinitions(task:{status:z.infer<typeof status>;list:{id:string;name?:string};folder?:{name:string;hidden?:boolean}|null;custom_fields?:unknown[]|null},
  environment:SourceEnvironment):SourceDefinitions {
  const missing=<T extends {id:string}>(known:T[]|undefined,row:T)=>known?.some(entry=>entry.id===row.id)?[]:[row];
  const known=new Map(environment.fields?.map(definition=>[definition.id,definition]));
  const {name}=task.list;
  return {statuses:missing(environment.statuses,statusRow(task.status)),
    components:name?missing(environment.components,{...component({id:task.list.id,name,folder:task.folder?.hidden?undefined:task.folder?.name}),archived:true}):[],
    fields:(task.custom_fields??[]).map(record).filter(row=>row.value!==undefined && row.value!==null).flatMap(row=>{
      const before=known.get(String(row.id)),definition=definitionOf(row,before);
      return definition && definition!==before?[definition]:[];
    })};
}

export function clickUpFieldValues(customFields:readonly unknown[],environment:SourceEnvironment) {
  const definitions=new Map(environment.fields?.map(definition=>[definition.id,definition]));
  const fields:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const raw of customFields) {
    const row=record(raw);
    const definition=typeof row.id==='string'?definitionOf(row,definitions.get(row.id)):undefined;
    if (!definition || !Object.hasOwn(row,'value')) continue;
    const value=fieldValue(definition,row.value,row);
    if (value!==undefined) fields[definition.id]=value;
  }
  return fields;
}
