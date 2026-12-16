import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import {redmineId} from './redmine-http';
import {redmineText} from './redmine-text';

// Built-in Redmine attributes without a destination counterpart travel as fields with their Redmine labels.
export const redmineStandardFields:SourceField[]=[
  {id:'start_date',name:'Start date',kind:'date',global:true},
  {id:'estimated_hours',name:'Estimated time',kind:'number',global:true},
  {id:'done_ratio',name:'% Done',kind:'number',global:true},
];

// https://www.redmine.org/projects/redmine/wiki/Rest_api#Working-with-custom-fields:
// a multiple value is an array and the multiple flag is omitted for single values.
export const customValue=z.object({id:redmineId,value:z.union([z.string(),z.array(z.string()),z.null()]).optional()});
export type RedmineFieldSource={custom_fields?:z.output<typeof customValue>[];start_date:string|null;estimated_hours?:number|null;done_ratio?:number|null};

function scalar(field:SourceField,value:string,versions:Map<string,string>):string|{id:string;name:string}|undefined {
  const option=field.options?.find(o=>o.id===value);
  switch (field.kind) {
    case 'single':case 'multiple':return option??{id:value,name:value};
    case 'people':return {id:value,name:value};
    case 'versions':return {id:value,name:versions.get(value)??value};
    default:return value;
  }
}

function customFieldValue(field:SourceField,raw:string|string[]|null|undefined,versions:Map<string,string>):SourceFieldValue|undefined {
  if (raw===null || raw===undefined || raw==='') return null;
  if (Array.isArray(raw)) {
    const values=raw.filter(Boolean).flatMap(v=>{const parsed=scalar(field,v,versions);return parsed===undefined?[]:[parsed];});
    return field.kind==='unknown' || field.kind==='text'?values.map(v=>typeof v==='string'?v:v.name).join(', '):values;
  }
  if (field.kind==='number') {
    const number=Number(raw);
    return Number.isFinite(number)?number:undefined;
  }
  if (field.kind==='paragraph') return redmineText(raw);
  if (field.kind==='multiple') {
    const value=scalar(field,raw,versions);
    return value===undefined || typeof value==='string'?undefined:[value];
  }
  return scalar(field,raw,versions);
}

export function redmineFieldValues(issue:RedmineFieldSource,environment:SourceEnvironment):SourceIssueEnvironment {
  if (!environment.fields) return {};
  const versions=new Map(environment.versions?.map(v=>[v.id,v.name]));
  const fields:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  const standard:Record<string,SourceFieldValue|undefined>={start_date:issue.start_date,estimated_hours:issue.estimated_hours,done_ratio:issue.done_ratio};
  const custom=new Map((issue.custom_fields??[]).map(f=>[f.id,f.value]));
  for (const field of environment.fields) {
    if (field.readable===false) continue;
    if (Object.hasOwn(standard,field.id)) {
      const value=standard[field.id];
      if (value!==undefined) fields[field.id]=value;
      continue;
    }
    if (!custom.has(field.id)) continue;
    const value=customFieldValue(field,custom.get(field.id),versions);
    if (value!==undefined) fields[field.id]=value;
  }
  return {fields};
}
