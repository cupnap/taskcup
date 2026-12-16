import {plainTextDocument} from '@taskcup/shared';
import type {SourceField,SourceFieldValue} from '../project-environment';
import type {SourcePerson,SourceText,SourceValue} from '../project-source';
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

export function statusLabel(value:MondayValue|undefined):{id:string;name:string}|undefined {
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
    case 'single':return statusLabel(value)??null;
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
  group:{id:string;title:string}|null|undefined) {
  const byId=new Map(values.map(value=>[prefix+value.id,value]));
  const result:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const field of fields) {
    if (field.id===groupField) {
      if (!prefix && group) result[field.id]={id:group.id,name:safe(group.title)};
      continue;
    }
    const value=byId.get(field.id);
    if (!value) continue;
    const parsed=fieldValue(field,value,people);
    if (parsed!==undefined) result[field.id]=parsed;
  }
  return result;
}
