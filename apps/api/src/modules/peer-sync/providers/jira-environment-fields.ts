import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldKind,SourceFieldValue,SourceIssueEnvironment} from '../project-environment';
import type {SourceProject,SourceRenderContext,SourceValue} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {convertAdf} from './jira-adf';
import {jiraProjectId,personShape} from './jira-project-http';
import {count,identifier,invalid,pageResponse,read} from './source-http';
import {visibleName} from './source-people';

const prefix='com.atlassian.jira.plugin.system.customfieldtypes:';
const kinds=new Map<string,SourceFieldKind>(Object.entries({
  textfield:'text',textarea:'paragraph',float:'number',datepicker:'date',datetime:'datetime',select:'single',multiselect:'multiple',
  cascadingselect:'cascade',multicheckboxes:'checkboxes',radiobuttons:'radio',userpicker:'people',multiuserpicker:'people',
  grouppicker:'groups',multigrouppicker:'groups',labels:'labels',url:'url',version:'versions',multiversion:'versions',project:'project',
}));
const managed=new Map<string,[SourceFieldKind,NonNullable<SourceField['service']>]>([
  ['com.pyxis.greenhopper.jira:gh-sprint',['unknown','sprint']],['com.pyxis.greenhopper.jira:gh-epic-link',['text','epic']],
  ['com.pyxis.greenhopper.jira:gh-lexo-rank',['text','rank']],['com.pyxis.greenhopper.jira:jsw-story-points',['number','estimate']],
  ['com.atlassian.jira.plugin.system.customfieldtypes:atlassian-team',['text','team']],
  ['com.atlassian.teams:rm-teams-custom-field-team',['text','team']],
]);
const field=z.object({id:identifier,name:identifier,stableId:z.string().optional(),scope:z.object({type:z.string(),
  project:z.object({id:identifier}).optional()}).nullish(),schema:z.object({type:z.string(),custom:z.string().optional()}).nullish()});
const page=z.object({startAt:count,isLast:z.boolean(),values:z.array(field)});

export async function jiraFields(transport:PeerTransport,project:SourceProject):Promise<SourceField[]> {
  const found=new Map<string,SourceField>();
  let start=0;
  for (;;) {
    const params=new URLSearchParams({type:'custom',projectIds:read(jiraProjectId,project.id),startAt:String(start),maxResults:'100'});
    const data=read(page,await pageResponse(transport,'/field/search?'+params));
    if (data.startAt!==start || (!data.isLast && !data.values.length)) throw invalid();
    for (const {id,name,scope,schema,stableId} of data.values) {
      if (scope?.type==='PROJECT' && scope.project?.id!==project.id) continue;
      const custom=schema?.custom??'';
      const special=managed.get(custom);
      const kind=special?.[0]??(custom.startsWith(prefix)?kinds.get(custom.slice(prefix.length)):undefined)??'unknown';
      const service=special?.[1]??(kind==='number' && stableId==='sfid:story-points'?'estimate':undefined);
      found.set(id,{id,name,kind,global:scope?.type!=='PROJECT',multiple:schema?.type==='array',...service && {service}});
    }
    if (data.isLast) return [...found.values()];
    start+=data.values.length;
  }
}

function obj(value:unknown):Record<string,unknown> {
  return typeof value==='object' && value!==null && !Array.isArray(value)?value as Record<string,unknown>:{};
}
function safeText(value:string) {return value.replace(/[\0\p{Cs}]/gu,'�');}
function label(value:unknown):string|undefined {
  if (typeof value==='string') return safeText(value);
  if (typeof value==='number' || typeof value==='boolean') return String(value);
  const record=obj(value);
  for (const key of ['displayName','value','label','name','title','key']) {
    const display=record[key];
    if (key==='displayName' && typeof display==='string') return visibleName(label(record.accountId)??'…',safeText(display));
    if (typeof display==='string') return safeText(display);
    if (typeof display==='number' || typeof display==='boolean') return String(display);
  }
}
function reference(value:unknown):SourceValue|undefined {
  const name=label(value);
  if (!name) return;
  const row=obj(value);
  const id=row.id??row.groupId??row.accountId??row.key??name;
  return {id:typeof id==='string'?safeText(id):typeof id==='number'?String(id):name,name};
}
function scalar(field:SourceField,input:unknown):string|SourceValue|undefined {
  if (typeof input==='string') return safeText(input);
  if (field.kind==='people') {
    const user=personShape.safeParse(input);
    if (user.success) return {...user.data,id:safeText(user.data.id),name:safeText(user.data.name)};
  }
  return reference(input);
}

function value(field:SourceField,input:unknown,context:SourceRenderContext & {baseUrl:string}):SourceFieldValue|undefined {
  if (input===null) return null;
  if (field.kind==='paragraph') return convertAdf(input,{...context,people:undefined,attachments:undefined});
  if (field.kind==='datetime' && typeof input==='string' && Number.isFinite(Date.parse(input))) return new Date(input).toISOString();
  if (field.kind==='cascade') {
    const parent=reference(input);
    const child=reference(obj(input).child);
    return parent?(child?[parent,child]:[parent]):undefined;
  }
  if (field.kind==='unknown' || field.service==='team') {
    if (typeof input==='number'||typeof input==='boolean') return String(input);
    if (Array.isArray(input)) return input.map(label).filter(Boolean).join(', ');
    return label(input);
  }
  if (field.kind==='number') return typeof input==='number' && Number.isFinite(input)?input:undefined;
  if (Array.isArray(input)) return input.flatMap(item=>{const parsed=scalar(field,item);return parsed===undefined?[]:[parsed];});
  return scalar(field,input);
}

export function jiraFieldValues(raw:Record<string,unknown>,environment:SourceEnvironment,
  context:SourceRenderContext & {baseUrl:string}):SourceIssueEnvironment {
  if (!environment.fields) return {};
  const fields:Record<string,SourceFieldValue>=Object.create(null) as Record<string,SourceFieldValue>;
  for (const field of environment.fields) {
    if (field.readable===false || field.service==='rank' || field.service==='sprint' || !Object.hasOwn(raw,field.id)) continue;
    const parsed=value(field,raw[field.id],context);
    if (parsed!==undefined) fields[field.id]=parsed;
  }
  return {fields};
}
