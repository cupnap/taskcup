import {z} from 'zod';
import type {SourceEnvironment,SourceSprint} from '../project-environment';
import type {SourceProject} from '../project-source';
import {dayEnd} from './source-sprints';
import {entityId,instant,millis,type YouTrackClient} from './youtrack-http';
import {maybeCut,unlessUnavailable} from './youtrack-nested';

const sprintShape=z.object({id:entityId,name:z.string().min(1).max(255),goal:z.string().nullish(),start:millis.nullish(),finish:millis.nullish(),
  archived:z.boolean().nullish(),isDefault:z.boolean().nullish()});
const agile=z.object({id:entityId,name:z.string().nullish(),projects:z.array(z.object({id:entityId})).nullish()});
const issueOwners=z.object({issues:z.array(z.object({project:z.object({id:entityId}).nullish()})).nullish()});
type Boards={ids:string[];unknown:{id:string;name:string}[]};

// https://www.jetbrains.com/help/youtrack/devportal/api-entity-Sprint.html: the finish is the end date, so the sprint lasts through it.
const sprintEnd=(finish:number)=>dayEnd(instant.parse(finish));

export function sprintState(sprint:z.infer<typeof sprintShape>,now=Date.now()):SourceSprint['state'] {
  if (sprint.archived || sprint.finish!=null && Date.parse(sprintEnd(sprint.finish))<now) return 'closed';
  if (sprint.start!=null && sprint.start<=now || sprint.start==null && sprint.finish==null && sprint.isDefault) return 'active';
  return 'future';
}

export function sourceSprint(sprint:z.infer<typeof sprintShape>,now=Date.now()):SourceSprint {
  const state=sprintState(sprint,now);
  return {id:sprint.id,name:sprint.name,state,calendar:sprint.archived?'state':'dates',...sprint.goal && {goal:sprint.goal},
    startDate:sprint.start==null?null:instant.parse(sprint.start),endDate:sprint.finish==null?null:instant.parse(sprint.finish),
    completeDate:state==='closed' && sprint.finish!=null?sprintEnd(sprint.finish):null};
}

const sprintsPath=(board:string)=>'agiles/'+encodeURIComponent(board)+'/sprints';

// The API has no further page for the projects of a board. An issue of the project in its sprints shows that the board is the project's;
// without one nothing is known.
async function planned(client:YouTrackClient,project:SourceProject,board:string) {
  const sprints=await unlessUnavailable(()=>client.all(sprintsPath(board),'id,issues(id,project(id))',issueOwners),[]);
  return sprints.some(sprint=>sprint.issues?.some(issue=>issue.project?.id===project.id))?true:undefined;
}

async function projectAgiles(client:YouTrackClient,project:SourceProject):Promise<Boards> {
  const found:Boards={ids:[],unknown:[]};
  for (const board of await client.all('agiles','id,name,projects(id)',agile)) {
    const shown=board.projects?.some(p=>p.id===project.id) || maybeCut(board.projects) && await planned(client,project,board.id);
    if (shown) found.ids.push(board.id);
    else if (shown===undefined) found.unknown.push({id:board.id,name:board.name||board.id});
  }
  return found;
}

export async function projectSprints(client:YouTrackClient,project:SourceProject):Promise<Pick<SourceEnvironment,'sprints'|'incomplete'>> {
  const found=new Map<string,SourceSprint>(),{ids,unknown}=await projectAgiles(client,project);
  for (const id of ids) {
    for (const sprint of await client.all(sprintsPath(id),'id,name,goal,start,finish,archived,isDefault',sprintShape))
      found.set(sprint.id,sourceSprint(sprint));
  }
  return {sprints:[...found.values()],...unknown.length && {incomplete:unknown.map(board=>({...board,sprints:true as const}))}};
}

// Issues by the lists of the sprints. A sprint whose list may be cut names only some of its issues.
export type SprintMembership={known:ReadonlySet<string>;issues:ReadonlyMap<string,string[]>;cut:boolean};

// Sprint membership lives on the board, not on the issue.
export async function sprintMembership(client:YouTrackClient,project:SourceProject):Promise<SprintMembership> {
  const shape=z.object({id:entityId,issues:z.array(z.object({id:entityId})).nullish()});
  const known=new Set<string>(),issues=new Map<string,string[]>();
  let cut=false;
  await unlessUnavailable(async()=>{
    for (const id of (await projectAgiles(client,project)).ids) for (const sprint of await client.all(sprintsPath(id),'id,issues(id)',shape)) {
      known.add(sprint.id);
      cut||=maybeCut(sprint.issues);
      for (const issue of sprint.issues??[]) issues.set(issue.id,[...new Set([...issues.get(issue.id)??[],sprint.id])]);
    }
  },undefined);
  return {known,issues,cut};
}

// https://www.jetbrains.com/help/youtrack/devportal/resource-api-issues-issueID-sprints.html lists the sprints of one issue on every board.
export async function issueSprints(client:YouTrackClient,membership:SprintMembership,ids:string[]) {
  if (!membership.cut) return membership.issues;
  const result=new Map<string,string[]>();
  for (const id of ids) {
    const listed=membership.issues.get(id)??[];
    const own=await unlessUnavailable(()=>client.all('issues/'+encodeURIComponent(id)+'/sprints','id',z.object({id:entityId})),listed.map(sprint=>({id:sprint})));
    result.set(id,own.map(sprint=>sprint.id).filter(sprint=>membership.known.has(sprint)));
  }
  return result;
}
