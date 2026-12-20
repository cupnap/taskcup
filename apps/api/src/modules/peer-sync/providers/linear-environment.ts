import {canonicalJson} from '@taskcup/shared';
import {z} from 'zod';
import type {SourceComponent,SourceEnvironment,SourceField,SourceIssueEnvironment,SourceSprint,SourceStatus,SourceVersion} from '../project-environment';
import type {SourceProject} from '../project-source';
import {connection,invalid,linearId,nextCursor,pageInfo,pageInfoFields,read,timestamp,type LinearClient} from './linear-http';
import type {IssueNode} from './linear-issue-shape';

export const linearFields={
  estimate:{id:'estimate',name:'Estimate',kind:'number',global:false,service:'estimate'} satisfies SourceField,
  cycle:{id:'cycle',name:'Cycle',kind:'unknown',global:false,service:'sprint'} satisfies SourceField,
};
export const linearTypes={issue:{id:'issue',name:'Issue',level:'standard'},subIssue:{id:'sub-issue',name:'Sub-issue',level:'subtask'}} as const;
const stateFields='id name type';
const cycleFields='id number name description startsAt endsAt completedAt isActive isPast';
const milestoneFields='id name description targetDate status';
const projectFields=`id name description archivedAt projectMilestones(first: 50) { nodes { ${milestoneFields} } ${pageInfoFields} }`;
const catalogues={
  states:{selection:stateFields,arguments:'first: 250, includeArchived: true'},
  cycles:{selection:cycleFields,arguments:'first: 100, includeArchived: true'},
  projects:{selection:projectFields,arguments:'first: 50, includeArchived: true'},
} as const;
type Catalogue=keyof typeof catalogues;

const state=z.object({id:linearId,name:z.string().min(1).max(255),type:z.string()});
const cycle=z.object({id:linearId,number:z.number(),name:z.string().nullable(),description:z.string().nullable(),startsAt:timestamp,
  endsAt:timestamp,completedAt:timestamp.nullable(),isActive:z.boolean(),isPast:z.boolean()});
const milestone=z.object({id:linearId,name:z.string(),description:z.string().nullable(),targetDate:z.string().date().nullable(),status:z.string()});
const project=z.object({id:linearId,name:z.string(),description:z.string(),archivedAt:timestamp.nullable(),projectMilestones:connection(milestone)});
const environmentQuery=`query LinearEnvironment($team: String!) {
  team(id: $team) {
    id cyclesEnabled issueEstimationType
    ${Object.entries(catalogues).map(([field,c])=>`${field}(${c.arguments}) { nodes { ${c.selection} } ${pageInfoFields} }`).join('\n    ')}
  }
}`;
const statesQuery=`query LinearStates($team: String!) { team(id: $team) { id states(${catalogues.states.arguments}) { nodes { ${stateFields} } ${pageInfoFields} } } }`;
const milestonesQuery=`query LinearMilestones($id: String!, $after: String) {
  project(id: $id) { projectMilestones(first: 50, after: $after) { nodes { ${milestoneFields} } ${pageInfoFields} } }
}`;

type Page<T>={nodes:T[];pageInfo:z.output<typeof pageInfo>};
async function drain<T>(first:Page<T>,more:(after:string)=>Promise<Page<T>>) {
  const nodes=[...first.nodes],seen=new Set<string>();
  for (let after=nextCursor(first.pageInfo,null);after!==null;) {
    if (seen.has(after)) throw invalid();
    seen.add(after);
    const page=await more(after);
    nodes.push(...page.nodes);
    after=nextCursor(page.pageInfo,after);
  }
  return nodes;
}

function teamCatalogue<T>(client:LinearClient,team:string,field:Catalogue,shape:z.ZodType<T>) {
  const {selection,arguments:args}=catalogues[field];
  const document=`query LinearTeamCatalogue($team: String!, $after: String) {
  team(id: $team) { items: ${field}(${args}, after: $after) { nodes { ${selection} } ${pageInfoFields} } }
}`;
  const response=z.object({team:z.object({items:connection(shape)})});
  return async (after:string):Promise<Page<T>>=>(await client.query(document,{team,after},response,true)).team.items;
}

// WorkflowState.type: triage, backlog, unstarted, started, completed or canceled.
function status({id,name,type}:z.output<typeof state>):SourceStatus {
  return {id,name,category:type==='started'?'in-progress':['completed','canceled','duplicate'].includes(type)?'done':'todo'};
}

function sprint(c:z.output<typeof cycle>):SourceSprint {
  const closed=c.completedAt!==null || c.isPast;
  return {id:c.id,name:c.name?.trim()||'Cycle '+c.number,state:closed?'closed':c.isActive?'active':'future',
    ...c.description&&{goal:c.description},startDate:c.startsAt,endDate:c.endsAt,completeDate:closed?c.completedAt??c.endsAt:null};
}

function component(p:z.output<typeof project>):SourceComponent {
  return {id:p.id,name:p.name,...p.description&&{description:p.description},archived:p.archivedAt!==null};
}

function version(p:z.output<typeof project>,m:z.output<typeof milestone>):SourceVersion {
  return {id:m.id,name:Array.from(p.name+' / '+m.name).slice(0,255).join(''),...m.description&&{description:m.description},
    released:m.status==='done',archived:p.archivedAt!==null,startDate:null,releaseDate:m.targetDate};
}

export async function linearEnvironment(client:LinearClient,source:SourceProject):Promise<SourceEnvironment> {
  const team=read(linearId,source.id);
  const response=z.object({team:z.object({id:linearId,cyclesEnabled:z.boolean(),issueEstimationType:z.string(),
    states:connection(state),cycles:connection(cycle),projects:connection(project)})});
  const data=(await client.query(environmentQuery,{team},response)).team;
  if (data.id!==team) throw invalid();
  const states=await drain(data.states,teamCatalogue(client,team,'states',state));
  const cycles=await drain(data.cycles,teamCatalogue(client,team,'cycles',cycle));
  const projects=await drain(data.projects,teamCatalogue(client,team,'projects',project));
  const versions:SourceVersion[]=[];
  for (const p of projects) {
    const milestones=await drain(p.projectMilestones,async after=>
      (await client.query(milestonesQuery,{id:p.id,after},z.object({project:z.object({projectMilestones:connection(milestone)})}),true)).project.projectMilestones);
    versions.push(...milestones.map(m=>version(p,m)));
  }
  const estimates=data.issueEstimationType!=='notUsed';
  const sprints=data.cyclesEnabled || cycles.length>0;
  // Linear has no closed fields: the estimate leaves the list when the team turns estimates off.
  return {openFields:'all',types:[linearTypes.issue,linearTypes.subIssue],statuses:states.map(status),fields:[...estimates?[linearFields.estimate]:[],...sprints?[linearFields.cycle]:[]],
    ...sprints&&{sprints:cycles.map(sprint)},components:projects.map(component),versions};
}

export async function refreshLinearStatuses(client:LinearClient,source:SourceProject,current:SourceEnvironment) {
  const team=read(linearId,source.id);
  const response=z.object({team:z.object({id:linearId,states:connection(state)})});
  const data=(await client.query(statesQuery,{team},response)).team;
  if (data.id!==team) throw invalid();
  const statuses=(await drain(data.states,teamCatalogue(client,team,'states',state))).map(status);
  if (canonicalJson(statuses)===canonicalJson(current.statuses)) return;
  return {...current,statuses};
}

export function linearIssueEnvironment(node:IssueNode,env:SourceEnvironment):SourceIssueEnvironment {
  const values:SourceIssueEnvironment={};
  if (env.fields?.some(f=>f.id===linearFields.estimate.id)) values.fields={[linearFields.estimate.id]:node.estimate};
  if (env.sprints) values.sprints=node.cycle?[node.cycle.id]:[];
  if (env.components) values.components=node.project?[node.project.id]:[];
  if (env.versions) values.fixVersions=node.projectMilestone?[node.projectMilestone.id]:[];
  return values;
}
