import {z} from 'zod';
import {rejectedRecord} from '../project-reports';
import {SourceFailure,type RecordProblem,type SourcePage,type SourcePerson,type SourceProject} from '../project-source';
import {type ClickUpClient,type ClickUpReader,invalid,label,numericId,read,user} from './clickup-http';

const team=z.object({id:numericId,name:z.string(),members:z.array(z.object({user})).optional()});
const teams=z.object({teams:z.array(team).max(1000)});
const space=z.object({id:numericId,name:label.refine(value=>value.trim().length>0)});

const list=z.object({id:numericId,name:label});
const folder=z.object({id:numericId,name:label,hidden:z.boolean().optional(),lists:z.array(list).optional()});

export type ClickUpScope={team:string;space:string};

export function clickUpScope(project:Pick<SourceProject,'id'>):ClickUpScope {
  const match=/^([1-9]\d{0,19})-([1-9]\d{0,19})$/u.exec(project.id);
  if (!match) throw new SourceFailure('unavailable');
  return {team:match[1]!,space:match[2]!};
}

// Spaces have no key. Derive a stable one from the name; the end of the space ID is the fallback for names without
// Latin letters, short enough for the default site key format.
export function clickUpProjectKey(name:string,spaceId:string) {
  const words=name.normalize('NFKD').toUpperCase().split(/[^A-Z0-9]+/u).filter(Boolean);
  const candidate=words.length>1?words.map(word=>word[0]).join('').slice(0,10):(words[0]??'').slice(0,10);
  return /^[A-Z][A-Z0-9]{1,9}$/u.test(candidate)?candidate:'CU'+spaceId.slice(-8);
}

export function clickUpIssueKey(id:string) {
  return 'CU'+id.toUpperCase()+'-1';
}

export type ClickUpList={id:string;name:string;folder?:string};

// The folders of a space with the lists they come with, and the lists outside folders. Archived ones answer a separate request.
export async function clickUpPlaces(client:ClickUpReader,project:Pick<SourceProject,'id'>,archived:boolean) {
  const path='/space/'+clickUpScope(project).space;
  const {folders}=read(z.object({folders:z.array(folder)}),await client.get(path+'/folder',{archived}));
  const {lists:folderless}=read(z.object({lists:z.array(list)}),await client.get(path+'/list',{archived}));
  const named=folders.map(({hidden,...row})=>({...row,name:hidden?undefined:row.name}));
  const lists:ClickUpList[]=[...named.flatMap(group=>(group.lists??[]).map(row=>({...row,folder:group.name}))),...folderless];
  return {folders:named,folderless,lists};
}

// https://developer.clickup.com/reference/getlists
export async function clickUpFolderLists(client:ClickUpReader,id:string,archived:boolean) {
  try {return read(z.object({lists:z.array(list)}),await client.get('/folder/'+id+'/list',{archived})).lists;}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return [];
    throw error;
  }
}

async function workspaces(client:ClickUpClient) {
  return read(teams,await client.get('/team')).teams;
}

export async function clickUpProjects(client:ClickUpClient,cursor:string|null):Promise<SourcePage<SourceProject>> {
  const index=cursor===null?0:/^\d{1,4}$/u.test(cursor)?Number(cursor):NaN;
  if (!Number.isInteger(index)) throw new SourceFailure('invalid-cursor');
  const all=await workspaces(client);
  if (index>0 && index>=all.length) throw new SourceFailure('invalid-cursor');
  const current=all[index];
  if (!current) return {items:[],next:null};
  const data=read(z.object({spaces:z.array(z.unknown()).max(10000)}),await client.get('/team/'+current.id+'/space',{archived:false}));
  const items:SourceProject[]=[],problems:RecordProblem[]=[];
  for (const raw of data.spaces) {
    const parsed=space.safeParse(raw);
    if (!parsed.success) {problems.push(rejectedRecord('space-'+(items.length+problems.length+1),parsed.error));continue;}
    items.push({id:current.id+'-'+parsed.data.id,key:clickUpProjectKey(parsed.data.name,parsed.data.id),name:Array.from(parsed.data.name.trim()).slice(0,120).join('')});
  }
  return {items,next:index+1<all.length?String(index+1):null,...problems.length&&{problems}};
}

export async function clickUpPeople(client:ClickUpClient,project:SourceProject,cursor:string|null):Promise<SourcePage<SourcePerson>> {
  if (cursor!==null) throw new SourceFailure('invalid-cursor');
  const {team:id}=clickUpScope(project);
  const current=(await workspaces(client)).find(row=>row.id===id);
  if (!current) throw new SourceFailure('unavailable');
  if (!current.members) throw invalid();
  return {items:[...new Map(current.members.map(member=>[member.user.id,member.user])).values()],next:null};
}
