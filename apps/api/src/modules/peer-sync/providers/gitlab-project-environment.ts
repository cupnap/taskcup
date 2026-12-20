import type {SourceEnvironment,SourceField,SourceIssueEnvironment,SourceSprint,SourceStatus,SourceType,SourceVersion} from '../project-environment';
import {SourceFailure,type SourceProject,type SourceValue} from '../project-source';
import {otherAssigneesField} from './source-assignees';
import {read} from './source-http';
import {iterationSprint} from './source-sprints';
import type {GitLabClient} from './gitlab-project-http';
import {iterationShape,milestoneShape,type GitLabIssue} from './gitlab-project-shapes';
import {projectPath} from './gitlab-project-scope';
import type {z} from 'zod';

// https://docs.gitlab.com/api/issues/ issue_type values. Tasks are children of issues in the work item hierarchy.
const types:SourceType[]=[
  {id:'issue',name:'Issue',level:'standard'},{id:'incident',name:'Incident',level:'standard'},
  {id:'test_case',name:'Test case',level:'standard'},{id:'task',name:'Task',level:'subtask'},
];
const statuses:SourceStatus[]=[{id:'opened',name:'Open',category:'todo'},{id:'closed',name:'Closed',category:'done'}];
const severities=new Map([['UNKNOWN','Unknown severity'],['LOW','Low'],['MEDIUM','Medium'],['HIGH','High'],['CRITICAL','Critical']]);
export const weightField:SourceField={id:'weight',name:'Weight',kind:'number',global:false,service:'estimate'};

export function issueType(issue:Pick<GitLabIssue,'issue_type'|'type'>):SourceValue {
  const id=(issue.issue_type??issue.type??'issue').toLowerCase();
  return types.find(type=>type.id===id)??{id,name:id.replace(/_/gu,' ').replace(/^./u,letter=>letter.toUpperCase())};
}

export function issueStatus(issue:Pick<GitLabIssue,'state'>):SourceValue {
  return statuses.find(status=>status.id===issue.state) ?? statuses[0]!;
}

// GitLab has no issue priority; severity is the only ordered importance attribute on every issue.
export function issueSeverity(issue:Pick<GitLabIssue,'severity'>):SourceValue|null {
  const id=issue.severity?.toUpperCase();
  return id?{id,name:severities.get(id)??id}:null;
}

function sprintState(state:number|string):SourceSprint['state'] {
  if (state===2 || state==='current' || state==='started') return 'active';
  if (state===3 || state==='closed') return 'closed';
  return 'future';
}

export function sprint(raw:z.output<typeof iterationShape>):SourceSprint {
  const name=raw.title?.trim() || [raw.start_date,raw.due_date].filter(Boolean).join(' – ') || 'Iteration '+String(raw.id);
  return iterationSprint({id:String(raw.id),name,calendar:'state',state:sprintState(raw.state),goal:raw.description??undefined,startDate:raw.start_date,endDate:raw.due_date});
}

function version(raw:z.output<typeof milestoneShape>):SourceVersion {
  return {id:String(raw.id),name:raw.title,released:raw.state==='closed',archived:false,...raw.description&&{description:raw.description},
    startDate:raw.start_date??null,releaseDate:raw.due_date??null};
}

async function collect<T>(client:GitLabClient,path:string,params:URLSearchParams,convert:(raw:unknown)=>T) {
  const result:T[]=[];
  for await (const raw of client.all(path,params)) result.push(convert(raw));
  return result;
}

// https://docs.gitlab.com/api/iterations/ is a Premium feature; other tiers answer 403 or 404.
async function iterations(client:GitLabClient,project:SourceProject) {
  try {
    return await collect(client,projectPath(project.id)+'/iterations',new URLSearchParams({include_ancestors:'true'}),raw=>sprint(read(iterationShape,raw)));
  } catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable') return;
    throw error;
  }
}

// Weight is exposed on issues only where the tier supports it; a sample issue proves the key exists. The same tier lets an
// issue have several assignees: https://docs.gitlab.com/user/project/issues/multiple_assignees_for_issues/
async function premium(client:GitLabClient,project:SourceProject) {
  const page=await client.page(projectPath(project.id)+'/issues',new URLSearchParams({scope:'all',order_by:'updated_at',sort:'desc'}),1);
  return page.rows.some(raw=>typeof raw==='object' && raw!==null && Object.hasOwn(raw,'weight'));
}

export async function gitlabEnvironment(client:GitLabClient,project:SourceProject):Promise<SourceEnvironment> {
  const versions=await collect(client,projectPath(project.id)+'/milestones',new URLSearchParams({include_ancestors:'true'}),raw=>version(read(milestoneShape,raw)));
  const sprints=await iterations(client,project);
  return {types:[...types],statuses:[...statuses],versions,fields:await premium(client,project)?[weightField,otherAssigneesField]:[],...sprints&&{sprints}};
}

export function gitlabIssueEnvironment(raw:Record<string,unknown>,issue:GitLabIssue,environment:SourceEnvironment):SourceIssueEnvironment {
  const result:SourceIssueEnvironment={fixVersions:issue.milestone?[String(issue.milestone.id)]:[]};
  if (environment.fields?.some(field=>field.id===weightField.id) && Object.hasOwn(raw,'weight')) result.fields={[weightField.id]:issue.weight??null};
  if (Object.hasOwn(raw,'iteration')) {
    result.sprints=issue.iteration?[String(issue.iteration.id)]:[];
    if (issue.iteration && !environment.sprints?.some(known=>known.id===String(issue.iteration!.id))) result.sprintDefinitions=[sprint(issue.iteration)];
  }
  return result;
}
