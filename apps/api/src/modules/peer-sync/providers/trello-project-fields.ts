import {plainTextDocument} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceField,SourceFieldKind,SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import type {SourceProject,SourceValue} from '../project-source';
import {read,trelloId,type TrelloClient} from './trello-http';

// https://developer.atlassian.com/cloud/trello/guides/rest-api/getting-started-with-custom-fields/ shows the name beside the type,
// https://developer.atlassian.com/cloud/trello/rest/api-group-customfields/ inside `display`; both places are read.
const name=z.string().nullish().catch(undefined);
const option=z.object({id:trelloId,value:z.object({text:name}).nullish().catch(undefined)});
const options=z.array(z.unknown()).nullish().catch(undefined);
const definition=z.object({id:trelloId,type:z.string(),name,options,display:z.object({name,options}).nullish().catch(undefined)});
const item=z.object({idCustomField:trelloId,idValue:z.string().nullish(),value:z.unknown().optional()});
// Trello has one text type and documents no length for it, so it arrives as a paragraph, which holds long text.
const kinds=new Map<string,SourceFieldKind>([['text','paragraph'],['number','number'],['date','datetime'],['checkbox','checkboxes'],['list','single']]);

const safe=(value:string)=>value.replace(/[\0\p{Cs}]/gu,'�');
const label=(value:string|null|undefined,fallback:string)=>(value??'').replace(/[\0\p{Cs}\p{Cc}]/gu,' ').trim()||fallback;

function sourceOptions(rows:unknown[]):SourceValue[] {
  return rows.flatMap(row=>{
    const parsed=option.safeParse(row);
    return parsed.success?[{id:parsed.data.id,name:label(parsed.data.value?.text,parsed.data.id)}]:[];
  });
}

export async function trelloFields(client:TrelloClient,project:SourceProject):Promise<SourceField[]> {
  const rows=read(z.array(z.unknown()).max(10000),await client.json('/boards/'+read(trelloId,project.id)+'/customFields'));
  return rows.flatMap((row):SourceField[]=>{
    const parsed=definition.safeParse(row);
    if (!parsed.success) return [];
    const {id,type,display}=parsed.data;
    const kind=kinds.get(type)??'unknown';
    return [{id,name:label(parsed.data.name??display?.name,id),kind,global:false,
      ...kind==='single'&&{options:sourceOptions(parsed.data.options??display?.options??[])}}];
  });
}

// Every value is a string under the name of its type; a list names the chosen option by idValue instead.
function fieldValue(field:SourceField,{value,idValue}:z.output<typeof item>):SourceFieldValue|undefined {
  if (field.kind==='single') return idValue?field.options?.find(entry=>entry.id===idValue):null;
  const stored=typeof value==='object' && value!==null?Object.values(value).find(entry=>entry!==null && entry!==''):undefined;
  if (stored===undefined) return null;
  if (typeof stored==='object') return undefined;
  const text=safe(String(stored));
  switch (field.kind) {
    case 'number':return text.trim() && Number.isFinite(Number(text))?Number(text):undefined;
    case 'datetime':return Number.isFinite(Date.parse(text))?new Date(text).toISOString():undefined;
    case 'checkboxes':return text==='true'?[{id:'true',name:field.name}]:null;
    case 'paragraph':return {text,document:plainTextDocument(text),warnings:[]};
    default:return text;
  }
}

// A card lists only the fields it has a value for, so a field without an item is empty. That holds for a complete list only:
// without the list, or with an item that cannot be read, the fields it does not name are unread.
export function trelloFieldValues(items:readonly unknown[]|null|undefined,fields:readonly SourceField[]):SourceIssueEnvironment {
  const parsed=(items??[]).map(raw=>item.safeParse(raw));
  const found=new Map(parsed.flatMap(row=>row.success?[[row.data.idCustomField,row.data] as const]:[]));
  const complete=Boolean(items) && parsed.every(row=>row.success);
  const values:Record<string,SourceFieldValue>={},unread:string[]=[];
  for (const field of fields) {
    const row=found.get(field.id);
    const value=row?fieldValue(field,row):complete?null:undefined;
    if (value===undefined) unread.push(field.id);
    else values[field.id]=value;
  }
  return {fields:values,...unread.length&&{unread}};
}
