import {z} from 'zod';
import type {SourceEnvironment,SourceField,SourceFieldKind,SourceSprint} from '../project-environment';
import type {GitHubClient} from './github-http';
import {attempt,connectionShape,everyNode,pageInfo,readable,split,within} from './github-connections';
import {issueFieldAccess,issueFieldShape,projectAccess,projectShape as accessShape,repositoryVisibility,visibilitySelection,type Access} from './github-project-access';
import {githubProjectSchema,type GitHubProjectSchema} from './github-project-schema';
import {read} from './source-http';
import {iterationSprint} from './source-sprints';

// Types follow https://docs.github.com/public/fpt/schema.docs.graphql. An iteration field the project plans by becomes
// sprints; the others stay fields.
const kinds=new Map<string,SourceFieldKind>([['TEXT','text'],['NUMBER','number'],['DATE','date'],['SINGLE_SELECT','single'],
  ['MULTI_SELECT','multiple'],['ITERATION','single']]);
// Built-in fields repeat issue data, which is imported from the issue itself, or are computed from its pull requests and sub-issues.
const repeated=new Set(['TITLE','ASSIGNEES','LABELS','MILESTONE','REPOSITORY','ISSUE_TYPE','PARENT_ISSUE','CREATED','UPDATED','CLOSED',
  'SUB_ISSUES_PROGRESS','TRACKS','TRACKED_BY','LINKED_PULL_REQUESTS','REVIEWERS']);
const projectPage=20,fieldPage=30;

export const nodeId=z.string().min(1).max(255).regex(/^[A-Za-z0-9_=-]+$/u);
const label=z.string().min(1).max(255);
const option=z.object({id:z.string().min(1).max(255),name:label});
const iteration=z.object({id:z.string().min(1).max(255),title:z.string().max(1024),startDate:z.string().date().nullish(),
  duration:z.number().int().min(1).max(3660).nullish()});
const fieldShape=z.object({id:nodeId.optional(),name:label.optional(),dataType:z.string().optional(),options:z.array(option).optional(),isIssueField:z.boolean().optional(),
  issueField:issueFieldShape,configuration:z.object({iterations:z.array(iteration),completedIterations:z.array(iteration)}).optional()});
const fieldsShape=connectionShape(fieldShape);
const projectShape=z.object({id:nodeId,number:z.number().int().nullish(),title:label,closed:z.boolean(),...accessShape,fields:fieldsShape});
const projectsShape=z.object({repository:readable(z.object({visibility:repositoryVisibility,projectsV2:readable(connectionShape(projectShape))}))});
const moreFieldsShape=z.object({node:readable(z.object({fields:readable(fieldsShape)}))});

type ProjectField=z.output<typeof fieldShape>;
type Project=Omit<z.output<typeof projectShape>,'fields'> & {fields:(ProjectField & {open:boolean})[]};
type Repository={owner:string;name:string};

const fieldSelection=({issueFields,visibility}:GitHubProjectSchema)=>`${pageInfo} nodes{
    ... on ProjectV2FieldCommon{id name dataType${issueFields?' isIssueField':''}}
    ... on ProjectV2SingleSelectField{options{id name}}
    ... on ProjectV2IterationField{configuration{iterations{id title startDate duration} completedIterations{id title startDate duration}}}
    ${visibility.map(type=>`... on ${type}{issueField{${visibilitySelection}}}`).join(' ')}
  }`;
const projectsQuery=(schema:GitHubProjectSchema)=>`query($owner:String!,$name:String!,$after:String){repository(owner:$owner,name:$name){visibility projectsV2(first:${projectPage},after:$after){${pageInfo} nodes{
  id number title closed public fields(first:${fieldPage}){${fieldSelection(schema)}}
}}}}`;
const moreFieldsQuery=(schema:GitHubProjectSchema)=>`query($id:ID!,$after:String){node(id:$id){... on ProjectV2{fields(first:${fieldPage},after:$after){${fieldSelection(schema)}}}}}`;

const fieldAccess=(field:ProjectField,schema:GitHubProjectSchema):Access=>
  schema.issueFields && field.isIssueField!==false?issueFieldAccess(field.issueField):'open';

async function readProjects(client:GitHubClient,{owner,name}:Repository,schema:GitHubProjectSchema) {
  const page=async(after:string|null)=>read(projectsShape,await client.graphql(projectsQuery(schema),{owner,name,after})).repository;
  const first=await attempt(()=>page(null));
  const found=await everyNode(within(first,repository=>repository.projectsV2),async after=>within(await page(after),repository=>repository.projectsV2));
  const projects:Project[]=[],incomplete:NonNullable<SourceEnvironment['incomplete']>=found.gap?[{name:'GitHub Projects'}]:[];
  for (const project of found.nodes) {
    const fields=await everyNode(project.fields,
      async after=>within(read(moreFieldsShape,await client.graphql(moreFieldsQuery(schema),{id:project.id,after})).node,node=>node.fields));
    const around=projectAccess(project,split(first).value?.visibility);
    const known=fields.nodes.map(field=>({field,access:around==='open'?fieldAccess(field,schema):around})).filter(({access})=>access!=='unknown');
    if (fields.gap || known.length<fields.nodes.length) incomplete.push({id:project.id,name:project.title});
    projects.push({...project,fields:known.map(({field,access})=>({...field,open:access==='open'}))});
  }
  return {projects,incomplete};
}

// A board shows one sprint timeline: the oldest open project leads, so that a project created later does not replace it.
function sprintField(projects:readonly Project[]) {
  const ordered=[...projects].sort((a,b)=>Number(a.closed)-Number(b.closed) || (a.number??Infinity)-(b.number??Infinity));
  return ordered.flatMap(project=>project.fields).find(field=>field.open && field.id && field.dataType==='ITERATION');
}

export const githubSprintId=(field:string,iteration:string)=>field+':'+iteration;

function lastDay({startDate,duration}:z.output<typeof iteration>) {
  return startDate && duration?new Date(Date.parse(startDate)+(duration-1)*86_400_000).toISOString().slice(0,10):null;
}

export function githubSprint(field:string,row:z.output<typeof iteration>,finished:boolean,today=new Date().toISOString().slice(0,10)):SourceSprint {
  const end=lastDay(row),start=row.startDate??null;
  const state=finished || end!==null && end<today?'closed':start!==null && start<=today?'active':'future';
  return iterationSprint({id:githubSprintId(field,row.id),name:row.title,state,calendar:finished?'state':'dates',startDate:start,endDate:end});
}

const sprints=({id,configuration}:ProjectField)=>[...(configuration?.completedIterations??[]).map(row=>githubSprint(id!,row,true)),
  ...(configuration?.iterations??[]).map(row=>githubSprint(id!,row,false))];

function environmentField(project:Project,field:Project['fields'][number],lead:ProjectField|undefined,schema:GitHubProjectSchema):SourceField[] {
  if (!field.id || !field.name || !field.dataType || repeated.has(field.dataType)) return [];
  const kind=kinds.get(field.dataType)??'unknown';
  const common={id:field.id,name:project.title+': '+field.name,kind,global:false,container:project.id};
  if (!field.open) return [{...common,readable:false}];
  const options=field.dataType==='ITERATION'
    ?[...field.configuration?.iterations??[],...field.configuration?.completedIterations??[]].map(({id,title})=>({id,name:title.trim()||id}))
    :field.options;
  const unread=kind==='unknown' || (field.isIssueField?!schema.issueValues.size:kind==='multiple' && !schema.multiSelect);
  return [{...common,...kind==='multiple'&&{multiple:true},
    ...options&&{options},...field===lead&&{service:'sprint' as const},...unread&&{unread:true as const}}];
}

export async function githubProjectEnvironment(client:GitHubClient,repo:Repository):Promise<Pick<SourceEnvironment,'sprints'|'incomplete'> & {fields:SourceField[]}> {
  const schema=split(await attempt(()=>githubProjectSchema(client))).value;
  if (!schema) return {fields:[],incomplete:[{name:'GitHub Projects'}]};
  const {projects,incomplete}=await readProjects(client,repo,schema);
  const lead=sprintField(projects);
  return {fields:projects.flatMap(project=>project.fields.flatMap(field=>environmentField(project,field,lead,schema))),
    ...lead&&{sprints:sprints(lead)},...incomplete.length&&{incomplete}};
}
