import {z} from 'zod';
import type {SourceFieldKind,SourceFieldValue} from '../project-environment';
import type {SourceRenderContext,SourceValue} from '../project-source';
import {day,entityId,instant,person} from './youtrack-http';
import {youtrackText} from './youtrack-text';

export type FieldRole='status'|'type'|'priority'|'assignee'|'dueDate'|'fixVersions'|'affectedVersions'|'components';
export type FieldDefinition={id:string;name:string;type:string};

export const openStatus={id:'youtrack-open',name:'Open'};
export const fallbackType={id:'youtrack-issue',name:'Issue'};

// Built-in Taskcup attributes that YouTrack keeps as conventional project custom fields.
const roles:[FieldRole,string,RegExp][]=[
  ['status','State',/^state\[1\]$/u],['type','Type',/^enum\[1\]$/u],['priority','Priority',/^enum\[1\]$/u],
  ['assignee','Assignee',/^user\[1\]$/u],['dueDate','Due Date',/^date$/u],['fixVersions','Fix versions',/^version\[[1*]\]$/u],
  ['affectedVersions','Affected versions',/^version\[[1*]\]$/u],['components','Subsystem',/^ownedField\[[1*]\]$/u],
];
const kinds:[RegExp,SourceFieldKind][]=[
  [/^(?:enum|build|ownedField|state|version)\[1\]$/u,'single'],[/^(?:enum|build|ownedField|version)\[\*\]$/u,'multiple'],
  [/^user\[[1*]\]$/u,'people'],[/^group\[[1*]\]$/u,'groups'],[/^date$/u,'date'],[/^date and time$/u,'datetime'],
  [/^(?:integer|float|period)$/u,'number'],[/^string$/u,'text'],[/^text$/u,'paragraph'],
];

export const fieldDefinition=z.object({id:entityId,name:z.string().min(1).max(255),fieldType:z.object({id:z.string().max(64)}).nullish()})
  .transform(({id,name,fieldType}):FieldDefinition=>({id,name,type:fieldType?.id??''}));
export const definitionFields='id,name,fieldType(id)';

export function assignRoles(fields:readonly FieldDefinition[]) {
  const result=new Map<string,FieldRole>();
  for (const [role,name,type] of roles) {
    const match=fields.find(f=>f.name.toLowerCase()===name.toLowerCase() && type.test(f.type) && !result.has(f.id))
      ??(role==='status'?fields.find(f=>type.test(f.type) && !result.has(f.id)):undefined);
    if (match) result.set(match.id,role);
  }
  return result;
}

// https://www.jetbrains.com/help/youtrack/devportal/api-entity-ProjectCustomField.html: isPublic is false for a field whose
// values only holders of Read Issue Private Fields see. Taskcup shows built-in attributes to every reader of an issue, so the role stays empty.
export const privateField=(field:{isPublic?:boolean|null}|null|undefined)=>field?.isPublic===false;

export function fieldKind(type:string):SourceFieldKind {
  return kinds.find(([pattern])=>pattern.test(type))?.[1]??'unknown';
}

export const valueFields='id,name,login,fullName,email,banned,isResolved,minutes,text';
const element=z.object({id:entityId,name:z.string().min(1).max(255)});
const period=z.object({minutes:z.number().int().safe()});
const text=z.object({text:z.string().nullish()});

function single(kind:SourceFieldKind,raw:unknown):string|number|SourceValue|undefined {
  if (kind==='people') return person.safeParse(raw).data;
  if (kind==='date') return day.safeParse(raw).data;
  if (kind==='datetime') return instant.safeParse(raw).data;
  if (kind==='number') return typeof raw==='number' && Number.isFinite(raw)?raw:period.safeParse(raw).data?.minutes;
  if (kind==='paragraph') return;
  if (typeof raw==='string') return raw.replace(/[\0\p{Cs}]/gu,'�');
  if (typeof raw==='number' || typeof raw==='boolean') return String(raw);
  const parsed=element.safeParse(raw);
  return parsed.success?{id:parsed.data.id,name:parsed.data.name}:undefined;
}

export function fieldValue(kind:SourceFieldKind,raw:unknown,context:SourceRenderContext):SourceFieldValue|undefined {
  if (raw===null || raw===undefined) return null;
  if (kind==='paragraph') {
    const parsed=text.safeParse(raw);
    return typeof raw==='string'?youtrackText(raw,{projectKey:context.projectKey}):parsed.success?youtrackText(parsed.data.text,{projectKey:context.projectKey}):undefined;
  }
  if (Array.isArray(raw)) {
    const items=raw.map(item=>single(kind,item));
    if (items.some(item=>item===undefined || typeof item==='number')) return;
    return items as (string|SourceValue)[];
  }
  if (kind==='unknown') {
    const value=single('text',raw);
    return typeof value==='object'?value.name:value;
  }
  return single(kind,raw);
}

export function elementValue(raw:unknown):SourceValue|null|undefined {
  if (raw===null || raw===undefined) return null;
  const parsed=element.safeParse(raw);
  return parsed.success?parsed.data:undefined;
}

export function elementIds(raw:unknown):string[]|undefined {
  if (raw===null || raw===undefined) return [];
  const parsed=z.union([element.transform(e=>[e]),z.array(element)]).safeParse(raw);
  return parsed.success?[...new Set(parsed.data.map(e=>e.id))]:undefined;
}
