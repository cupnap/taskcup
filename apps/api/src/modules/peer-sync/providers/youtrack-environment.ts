import {z} from 'zod';
import type {SourceComponent,SourceEnvironment,SourceField,SourceStatus,SourceType,SourceVersion} from '../project-environment';
import type {SourceProject} from '../project-source';
import {assignRoles,definitionFields,fallbackType,fieldDefinition,fieldKind,openStatus,privateField,type FieldRole} from './youtrack-fields';
import {day,entityId,millis,type YouTrackClient} from './youtrack-http';
import {typeVariants} from './source-hierarchy';
import {unlessUnavailable,wholeList} from './youtrack-nested';
import {projectSprints} from './youtrack-sprints';

const element=z.object({id:entityId,name:z.string().min(1).max(255),description:z.string().nullish(),isResolved:z.boolean().nullish(),
  ordinal:z.number().int().nullish(),archived:z.boolean().nullish(),released:z.boolean().nullish(),releaseDate:millis.nullish(),startDate:millis.nullish()});
type Element=z.infer<typeof element>;
const projectField=z.object({id:entityId,isPublic:z.boolean().nullish(),field:fieldDefinition,
  bundle:z.object({id:entityId.nullish(),values:z.array(z.unknown()).nullish()}).nullish()});
type ProjectField=z.infer<typeof projectField>;
const elementFields='id,name,description,isResolved,ordinal,archived,released,releaseDate,startDate';
const projectFieldParams=`id,isPublic,field(${definitionFields}),bundle(id,values(${elementFields}))`;
const openNames=new Set(['open','new','submitted','reopened','to do','backlog','to be discussed','no state']);

function elements(raw:{bundle?:{values?:unknown[]|null}|null}) {
  return (raw.bundle?.values??[]).flatMap(value=>{
    const parsed=element.safeParse(value);
    return parsed.success?[parsed.data]:[];
  }).sort((a,b)=>(a.ordinal??0)-(b.ordinal??0));
}

function statuses(values:Element[]):SourceStatus[] {
  const first=values.find(v=>!v.isResolved);
  return values.map(({id,name,isResolved})=>({id,name,
    category:isResolved?'done':first?.id===id || openNames.has(name.toLowerCase())?'todo':'in-progress'}));
}

export function typeLevel(name:string):SourceType['level'] {
  if (/^epic$/iu.test(name)) return 'epic';
  return /^sub-?task$/iu.test(name)?'subtask':'standard';
}

function versions(values:Element[]):SourceVersion[] {
  return values.map(v=>({id:v.id,name:v.name,...v.description && {description:v.description},released:v.released===true,archived:v.archived===true,
    startDate:v.startDate==null?null:day.parse(v.startDate),releaseDate:v.releaseDate==null?null:day.parse(v.releaseDate)}));
}

function components(values:Element[]):SourceComponent[] {
  return values.map(v=>({id:v.id,name:v.name,...v.description && {description:v.description},...v.archived && {archived:true}}));
}

// https://www.jetbrains.com/help/youtrack/devportal/resource-api-admin-customFieldSettings-bundles.html: a bundle path names its value type.
async function wholeBundle(client:YouTrackClient,row:ProjectField):Promise<ProjectField> {
  const type=/^(enum|state|version|ownedField|build)\[/u.exec(row.field.type)?.[1];
  if (!type || !row.bundle?.id) return row;
  const values=await wholeList(client,row.bundle.values,'admin/customFieldSettings/bundles/'+type+'/'+encodeURIComponent(row.bundle.id)+'/values',elementFields);
  return {...row,bundle:{...row.bundle,values:values as unknown[]|null|undefined}};
}

export async function youtrackEnvironment(client:YouTrackClient,project:SourceProject):Promise<SourceEnvironment> {
  const listed=await unlessUnavailable(()=>client.all('admin/projects/'+encodeURIComponent(project.id)+'/customFields',projectFieldParams,projectField),[]);
  const roles=assignRoles(listed.map(row=>row.field)),rows:ProjectField[]=[];
  for (const row of listed) rows.push(roles.has(row.field.id)?await wholeBundle(client,row):row);
  const byRole=(role:FieldRole)=>rows.filter(row=>roles.get(row.field.id)===role && !privateField(row)).flatMap(elements);
  const hidden=new Set(rows.filter(privateField).map(row=>roles.get(row.field.id)));
  const fields:SourceField[]=rows.filter(row=>!roles.has(row.field.id)).map(({isPublic,field})=>{
    const kind=fieldKind(field.type);
    return {id:field.id,name:field.name,kind,global:true,multiple:field.type.endsWith('[*]'),...privateField({isPublic}) && {readable:false}};
  });
  const releases=new Map([...byRole('fixVersions'),...byRole('affectedVersions')].map(v=>[v.id,v]));
  return {
    fields,statuses:hidden.has('status')?[{...openStatus,category:'todo'}]:statuses(byRole('status')),
    types:(hidden.has('type')?[fallbackType]:byRole('type')).flatMap(({id,name})=>typeVariants({id,name},typeLevel(name)??'standard')),
    versions:versions([...releases.values()]),components:components(byRole('components')),
    ...await unlessUnavailable(()=>projectSprints(client,project),{sprints:[]}),
  };
}
