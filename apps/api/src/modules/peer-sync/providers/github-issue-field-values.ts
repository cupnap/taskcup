import {z} from 'zod';
import type {SourceField,SourceFieldValue} from '../project-environment';
import type {SourceValue} from '../project-source';
import {isUnread} from './github-connections';
import {issueFieldAccess,issueFieldShape,visibilitySelection} from './github-project-access';

// Every member of ProjectV2IssueFieldValues in https://docs.github.com/public/fpt/schema.docs.graphql. Values differ in type,
// so each has its own alias: a query that gives one key two types is refused.
const option=z.object({id:z.string().min(1).max(255),name:z.string().min(1).max(255)});
const variants=new Map<string,{selection:string;kind:SourceField['kind'];parse:(raw:unknown)=>SourceFieldValue|undefined}>([
  ['IssueFieldTextValue',{selection:'text:value',kind:'text',parse:raw=>z.object({text:z.string()}).safeParse(raw).data?.text}],
  ['IssueFieldNumberValue',{selection:'number:value',kind:'number',parse:raw=>z.object({number:z.number()}).safeParse(raw).data?.number}],
  ['IssueFieldDateValue',{selection:'date:value',kind:'date',parse:raw=>z.object({date:z.string().date()}).safeParse(raw).data?.date}],
  ['IssueFieldSingleSelectValue',{selection:'optionId name',kind:'single',parse:raw=>{
    const row=z.object({optionId:option.shape.id.nullish(),name:option.shape.name}).safeParse(raw).data;
    return row && {id:row.optionId??row.name,name:row.name};
  }}],
  ['IssueFieldMultiSelectValue',{selection:'options{id name}',kind:'multiple',
    parse:raw=>z.object({options:z.array(option)}).safeParse(raw).data?.options.map(({id,name})=>({id,name}))}],
]);

export function issueFieldSelection(known:ReadonlySet<string>,visibility:boolean) {
  return '__typename '+[...variants].filter(([type])=>known.has(type))
    .map(([type,{selection}])=>`... on ${type}{${selection}${visibility?` field{${visibilitySelection}}`:''}}`).join(' ');
}

// The project field and the issue field behind it give the same option different ids.
function projectOption(value:SourceValue,field:SourceField) {
  const found=field.options?.find(row=>row.id===value.id)??field.options?.find(row=>row.name===value.name);
  return found?{id:found.id,name:found.name}:value;
}

// Null when the issue has no value or the field is closed to some of its readers. Undefined when there is a value this version
// cannot read: GitHub failed to answer, or the value is of a type it does not know or not of the field's kind.
export function issueFieldValue(raw:unknown,field:SourceField):SourceFieldValue|undefined {
  if (raw===null) return null;
  if (isUnread(raw)) return;
  const row=z.object({__typename:z.string(),field:issueFieldShape}).safeParse(raw).data;
  const variant=row && variants.get(row.__typename);
  if (!variant) return;
  const access=issueFieldAccess(row.field);
  if (access==='closed') return null;
  if (access==='unknown' || variant.kind!==field.kind) return;
  const value=variant.parse(raw);
  if (Array.isArray(value)) return value.length?(value as SourceValue[]).map(entry=>projectOption(entry,field)):null;
  return value && typeof value==='object'?projectOption(value as SourceValue,field):value;
}
