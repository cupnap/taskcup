import {z} from 'zod';
import type {SourceComponent,SourceEnvironment,SourceField,SourceSprint,SourceStatus,SourceType,SourceVersion} from '../project-environment';
import {SourceFailure,type SourceProject} from '../project-source';
import {assignRoles,definitionFields,fallbackType,fieldDefinition,fieldKind,openStatus,privateField,type FieldRole} from './youtrack-fields';
import {day,entityId,instant,millis,type YouTrackClient} from './youtrack-http';
import {typeVariants} from './source-hierarchy';

const element=z.object({id:entityId,name:z.string().min(1).max(255),description:z.string().nullish(),isResolved:z.boolean().nullish(),
  ordinal:z.number().int().nullish(),archived:z.boolean().nullish(),released:z.boolean().nullish(),releaseDate:millis.nullish(),startDate:millis.nullish()});
type Element=z.infer<typeof element>;
const projectField=z.object({id:entityId,isPublic:z.boolean().nullish(),field:fieldDefinition,
  bundle:z.object({values:z.array(z.unknown()).nullish()}).nullish()});
const projectFieldParams=`id,isPublic,field(${definitionFields}),bundle(values(id,name,description,isResolved,ordinal,archived,released,releaseDate,startDate))`;
const sprintShape=z.object({id:entityId,name:z.string().min(1).max(255),goal:z.string().nullish(),start:millis.nullish(),finish:millis.nullish(),
  archived:z.boolean().nullish(),isDefault:z.boolean().nullish()});
const agile=z.object({id:entityId,projects:z.array(z.object({id:entityId})).nullish()});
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

async function unlessUnavailable<T>(read:()=>Promise<T>,fallback:T) {
  try {return await read();}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return fallback;
    throw error;
  }
}

export function sprintState(sprint:z.infer<typeof sprintShape>,now=Date.now()):SourceSprint['state'] {
  if (sprint.archived || sprint.finish!=null && sprint.finish<now) return 'closed';
  if (sprint.start!=null && sprint.start<=now || sprint.start==null && sprint.finish==null && sprint.isDefault) return 'active';
  return 'future';
}

async function projectAgiles(client:YouTrackClient,project:SourceProject) {
  const boards=await client.all('agiles','id,projects(id)',agile);
  return boards.filter(board=>board.projects?.some(p=>p.id===project.id)).map(board=>board.id);
}

async function sprints(client:YouTrackClient,project:SourceProject):Promise<SourceSprint[]> {
  const found=new Map<string,SourceSprint>();
  for (const id of await projectAgiles(client,project)) {
    for (const sprint of await client.all('agiles/'+encodeURIComponent(id)+'/sprints','id,name,goal,start,finish,archived,isDefault',sprintShape)) {
      const state=sprintState(sprint);
      found.set(sprint.id,{id:sprint.id,name:sprint.name,state,...sprint.goal && {goal:sprint.goal},
        startDate:sprint.start==null?null:instant.parse(sprint.start),endDate:sprint.finish==null?null:instant.parse(sprint.finish),
        completeDate:state==='closed' && sprint.finish!=null?instant.parse(sprint.finish):null});
    }
  }
  return [...found.values()];
}

// Sprint membership lives on the board, not on the issue.
export async function sprintMembership(client:YouTrackClient,project:SourceProject) {
  const shape=z.object({sprints:z.array(z.object({id:entityId,issues:z.array(z.object({id:entityId})).nullish()})).nullish()});
  const result=new Map<string,string[]>();
  await unlessUnavailable(async()=>{
    for (const id of await projectAgiles(client,project)) {
      const board=shape.parse(await client.get('agiles/'+encodeURIComponent(id),new URLSearchParams({fields:'sprints(id,issues(id))'})));
      for (const sprint of board.sprints??[]) for (const issue of sprint.issues??[]) {
        const list=result.get(issue.id)??[];
        if (!list.includes(sprint.id)) list.push(sprint.id);
        result.set(issue.id,list);
      }
    }
  },undefined);
  return result;
}

export async function youtrackEnvironment(client:YouTrackClient,project:SourceProject):Promise<SourceEnvironment> {
  const rows=await unlessUnavailable(()=>client.all('admin/projects/'+encodeURIComponent(project.id)+'/customFields',projectFieldParams,projectField),[]);
  const roles=assignRoles(rows.map(row=>row.field));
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
    sprints:await unlessUnavailable(()=>sprints(client,project),[]),
  };
}
