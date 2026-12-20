import {plainTextDocument} from '@taskcup/shared';
import type {SourceField,SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import type {SourcePerson,SourceText,SourceValue} from '../project-source';
import {subitemPrefix} from './monday-board';
import {groupField} from './monday-columns';
import type {MondayValue} from './monday-shapes';
import {sourcePerson} from './source-people';

export type People=ReadonlyMap<string,SourcePerson>;
const safe=(value:string)=>value.replace(/[\0\p{Cs}]/gu,'�');

function raw(value:MondayValue|undefined):Record<string,unknown> {
  if (typeof value?.value!=='string') return typeof value?.value==='object' && value.value!==null?value.value as Record<string,unknown>:{};
  try {
    const parsed=JSON.parse(value.value) as unknown;
    return typeof parsed==='object' && parsed!==null && !Array.isArray(parsed)?parsed as Record<string,unknown>:{};
  } catch {return {};}
}

export function plainText(value:string):SourceText {
  const text=safe(value);
  return {text,document:plainTextDocument(text),warnings:[]};
}

export function personIds(value:MondayValue|undefined) {
  return (value?.persons_and_teams??[]).filter(entry=>entry.kind==='person').map(entry=>entry.id);
}

export function person(id:string,people:People):SourcePerson {
  return people.get(id)??sourcePerson({id,names:[],active:false});
}

// `unread` when the subitems summed up in the column have different statuses, or one the column does not list.
export function statusLabel(value:MondayValue|undefined,options:readonly SourceValue[]=[]):{id:string;name:string}|'unread'|undefined {
  if (value?.battery_value) {
    const keys=[...new Set(value.battery_value.filter(entry=>entry.count>0).map(entry=>entry.key))];
    if (!keys.length) return undefined;
    const label=keys.length===1?options.find(option=>option.id===keys[0]):undefined;
    return label?label.name?{id:label.id,name:safe(label.name)}:undefined:'unread';
  }
  const stored=raw(value).index;
  const index=value?.index??(typeof stored==='number'?stored:undefined);
  const name=value?.label??value?.text;
  return index===undefined || index===null || !name?undefined:{id:String(index),name:safe(name)};
}

export function dateValue(value:MondayValue|undefined) {
  const stored=raw(value).date;
  const date=value?.date??(typeof stored==='string'?stored:undefined);
  return date && /^\d{4}-\d{2}-\d{2}$/u.test(date) && Number.isFinite(Date.parse(date))?date:undefined;
}

export function tagNames(value:MondayValue|undefined) {
  if (value?.tags) return value.tags.map(tag=>safe(tag.name).trim()).filter(Boolean);
  return value?.text?value.text.split(',').map(tag=>safe(tag).trim()).filter(Boolean):[];
}

export function longText(value:MondayValue|undefined) {
  const text=raw(value).text;
  return typeof text==='string'?text:value?.text??'';
}

function fieldValue(field:SourceField,value:MondayValue,people:People):SourceFieldValue|undefined {
  const text=value.text?safe(value.text):null;
  switch (field.kind) {
    case 'number': {
      const number=text===null?NaN:Number(text.replace(/[\s,]/gu,''));
      return text===null?null:Number.isFinite(number)?number:undefined;
    }
    case 'date':return dateValue(value)??null;
    case 'single': {
      const label=statusLabel(value,field.options);
      return label==='unread'?undefined:label??null;
    }
    case 'multiple':return (value.values??[]).map(({id,label}):SourceValue=>({id,name:safe(label)}));
    case 'people':return personIds(value).map(id=>person(id,people));
    case 'labels':return tagNames(value);
    case 'paragraph':return text===null?null:plainText(longText(value));
    case 'url': {
      const url=raw(value).url;
      return typeof url==='string'?safe(url):text;
    }
    default:return text;
  }
}

export function mondayFieldValues(fields:readonly SourceField[],values:readonly MondayValue[],people:People,prefix:string,
  group:{id:string;title:string}|null|undefined):SourceIssueEnvironment {
  const byId=new Map(values.map(value=>[prefix+value.id,value]));
  const result:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  const unread:string[]=[];
  for (const field of fields) {
    if (field.id===groupField) {
      if (!prefix && group) result[field.id]={id:group.id,name:safe(group.title)};
      continue;
    }
    if (field.id.startsWith(subitemPrefix)!==Boolean(prefix)) continue;
    // monday.com answers every column of the board, an empty one without text, so one it leaves out was not read.
    const value=byId.get(field.id),parsed=value && fieldValue(field,value,people);
    if (parsed===undefined) unread.push(field.id);
    else result[field.id]=parsed;
  }
  return {fields:result,...unread.length&&{unread}};
}
