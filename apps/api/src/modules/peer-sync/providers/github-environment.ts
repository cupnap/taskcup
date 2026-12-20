import {z} from 'zod';
import type {SourceEnvironment,SourceStatus,SourceType,SourceVersion} from '../project-environment';
import {SourceFailure,type SourceProject} from '../project-source';
import {checkGitHubStatus,githubPageSize,type GitHubClient} from './github-http';
import {epicType,issueTypeId,plainIssueType,subIssueType} from './github-hierarchy';
import {githubProjectEnvironment} from './github-project-fields';
import {issueTypeShape,milestoneShape,type GitHubIssue} from './github-shapes';
import {otherAssigneesField} from './source-assignees';
import {read} from './source-http';

export const githubStatuses:SourceStatus[]=[
  {id:'open',name:'Open',category:'todo'},
  {id:'closed',name:'Closed',category:'done'},
  {id:'closed-not-planned',name:'Closed as not planned',category:'done'},
  {id:'closed-duplicate',name:'Closed as duplicate',category:'done'},
];

export function githubStatus(issue:Pick<GitHubIssue,'state'|'state_reason'>) {
  const id=issue.state==='open'?'open':issue.state_reason==='not_planned'?'closed-not-planned':issue.state_reason==='duplicate'?'closed-duplicate':'closed';
  const status=githubStatuses.find(row=>row.id===id)!;
  return {id:status.id,name:status.name};
}

const pageLimit=200;
async function pages<T>(client:GitHubClient,path:string,schema:z.ZodType<T>) {
  const items:T[]=[];
  for (let page=1;page<=pageLimit;page++) {
    const reply=await client.get(path+(path.includes('?')?'&':'?')+new URLSearchParams({per_page:String(githubPageSize),page:String(page)}));
    const rows=read(z.array(schema).max(githubPageSize),reply.body);
    items.push(...rows);
    if (!reply.next) return items;
    if (!rows.length) throw new SourceFailure('invalid-response');
  }
  throw new SourceFailure('invalid-response');
}

async function organizationTypes(client:GitHubClient,owner:string):Promise<SourceType[]> {
  const reply=await client.raw('/orgs/'+encodeURIComponent(owner)+'/issue-types');
  try {checkGitHubStatus(reply);}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return [];
    throw error;
  }
  let raw:unknown;
  try {raw=JSON.parse(reply.body.toString('utf8'));}
  catch {throw new SourceFailure('invalid-response');}
  return read(z.array(issueTypeShape),raw).filter(type=>type.is_enabled!==false)
    .map(type=>({id:issueTypeId(type.id),name:type.name,level:'standard' as const}));
}

async function milestones(client:GitHubClient,path:string):Promise<SourceVersion[]> {
  const rows=await pages(client,path+'/milestones?state=all',milestoneShape);
  return rows.map(row=>({id:String(row.id),name:row.title,released:row.state==='closed',archived:false,
    ...row.description?{description:row.description}:{},releaseDate:row.due_on?row.due_on.slice(0,10):null}));
}

export async function githubEnvironment(client:GitHubClient,project:SourceProject):Promise<SourceEnvironment> {
  const repo=await client.repository(project);
  const types=await organizationTypes(client,repo.owner);
  const {fields,...projects}=await githubProjectEnvironment(client,repo);
  return {statuses:githubStatuses,types:[epicType,plainIssueType,...types,subIssueType],
    versions:await milestones(client,repo.path),fields:[otherAssigneesField,...fields],...projects};
}
