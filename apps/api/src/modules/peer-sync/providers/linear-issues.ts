import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceProject,type SourceRenderContext} from '../project-source';
import {connection,invalid,linearId,nextCursor,pageInfoFields,personShape,read,userFields,type LinearClient} from './linear-http';
import {linearIssueEnvironment,linearTypes} from './linear-environment';
import {completeLinearIssue,type CompleteIssue} from './linear-issue-graph';
import {issueSelection,issueShape} from './linear-issue-shape';
import {linearAddress,linearText} from './linear-text';
import {linearUploads} from './linear-uploads';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';
import {nestedUnder,outsideLoop} from './source-nesting';

export type LinearContext=SourceRenderContext & {baseUrl:string};
type Available=Extract<SourceIssue,{availability:'available'}>;

// https://linear.app/developers/pagination: up to 250 records. Nested connections keep a page within the 10,000-point query limit.
const pageSize=25;
// Linear applies updates synchronously. Overlap windows to absorb clock skew between the Date header and the write.
const overlapMs=5*60*1000;
const priorities=new Map([[1,'Urgent'],[2,'High'],[3,'Medium'],[4,'Low']]);
const relationNames=new Map([['blocks','blocks'],['duplicate','duplicates'],['related','relates'],['similar','relates']]);
const windowShape=z.object({after:z.string().min(1).max(4096),from:z.number().int().nonnegative().nullable(),
  until:z.number().int().nonnegative(),project:linearId,changes:z.boolean()}).strict();
const issuesQuery=`query LinearIssues($filter: IssueFilter, $after: String) {
  issues(first: ${pageSize}, after: $after, filter: $filter, includeArchived: true, sort: [{createdAt: {order: Ascending}}]) {
    nodes { ${issueSelection} } ${pageInfoFields}
  }
}`;
const issueQuery=`query LinearIssue($id: String!) { issue(id: $id) { ${issueSelection} } }`;
const cutoverQuery=`query LinearIssueIds($filter: IssueFilter, $after: String) {
  issues(first: 250, after: $after, filter: $filter, includeArchived: true) { nodes { id trashed team { id } } ${pageInfoFields} }
}`;
const membersQuery=`query LinearMembers($team: String!, $after: String) {
  team(id: $team) { members(first: 100, after: $after) { nodes { ${userFields} } ${pageInfoFields} } }
}`;

function priority(value:number) {
  if (value===0) return null;
  return {id:String(value),name:priorities.get(value)??'Priority '+value};
}

const typeOf=({parent}:CompleteIssue)=>{
  const {id,name}=parent && !parent.outside?linearTypes.subIssue:linearTypes.issue;
  return {id,name};
};

function render(issue:CompleteIssue,project:SourceProject,context:LinearContext,isUpload:(url:string)=>boolean,files?:ReadonlyMap<string,string>):SourceIssue {
  const {node}=issue;
  if (node.team.id!==project.id || node.trashed) return {id:node.id,key:node.identifier,availability:'unavailable'};
  const description={...linearText(node.description,{projectKey:project.key,baseUrl:context.baseUrl,isUpload,issueKey:node.identifier,files,
    targetKey:context.targetKey,cardPath:context.cardPath}),
    pairText:node.description??''};
  const embedded=new Set([node.description,...issue.comments].flatMap(text=>linearUploads(text,isUpload).map(upload=>upload.id)));
  const links:Available['links']=[
    ...issue.relations.map(r=>({type:{id:r.type,name:relationNames.get(r.type)??r.type},inward:false,other:{id:r.relatedIssue.id,key:r.relatedIssue.identifier}})),
    ...issue.inverseRelations.map(r=>({type:{id:r.type,name:relationNames.get(r.type)??r.type},inward:true,other:{id:r.issue.id,key:r.issue.identifier}})),
  ];
  const environment=context.environment && linearIssueEnvironment(node,context.environment);
  return {id:node.id,key:node.identifier,availability:'available',...environment&&{environment},...node.creator&&{participants:[node.creator]},
    title:node.title,description,created:node.createdAt,updated:node.updatedAt,author:node.creator,creator:node.creator,assignee:node.assignee,
    type:typeOf(issue),status:{id:node.state.id,name:node.state.name},priority:priority(node.priority),
    ...issue.parentLoop?outsideLoop(node.id,issue.directParent,links):nestedUnder(issue.parent,issue.directParent,links),...sourceLabels(issue.labels),dueDate:node.dueDate,
    comments:issue.comments.length,attachments:issue.attachments+embedded.size,worklogs:0,
    ...mergeState(context,{markup:'markdown',text:node.description??'',address:linearAddress(context.baseUrl)})};
}

async function renderPage(client:LinearClient,project:SourceProject,raw:unknown[],context:LinearContext) {
  const complete=new Map<unknown,CompleteIssue>();
  for (const row of raw) {
    const parsed=issueShape.safeParse(row);
    if (parsed.success && parsed.data.team.id===project.id && !parsed.data.trashed)
      complete.set(row,await completeLinearIssue(client,project,parsed.data,context));
  }
  const isUpload=(url:string)=>client.isUpload(url);
  const withFiles=context.previewDetails?[]:[...complete.values()].filter(issue=>linearUploads(issue.node.description,isUpload).length).map(issue=>issue.node.id);
  const files=await linearFiles(context,withFiles);
  return parseRecords(raw,row=>{
    const issue=complete.get(row)??{...emptyGraph,node:read(issueShape,row)};
    return render(issue,project,context,isUpload,files.get(issue.node.id));
  });
}

const emptyGraph:Omit<CompleteIssue,'node'>={labels:[],relations:[],inverseRelations:[],comments:[],attachments:0,parent:null};

// Taskcup files already transferred for the uploads embedded in each issue's text, by upload address.
export async function linearFiles(context:LinearContext,issueIds:string[]) {
  const result=new Map<string,Map<string,string>>();
  if (!issueIds.length || !context.attachmentReferences) return result;
  for (const [issue,references] of await context.attachmentReferences(issueIds))
    result.set(issue,new Map(references.map(({reference,localId})=>[reference,localId])));
  return result;
}

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An expired checkpoint restarts the same committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function epoch(text:string) {
  if (!/^\d{1,15}$/u.test(text)) throw new SourceFailure('invalid-cursor');
  return Number(text);
}

const teamFilter=(project:SourceProject)=>({team:{id:{eq:read(linearId,project.id)}}});

export async function linearIssuePage(client:LinearClient,project:SourceProject,cursor:SourceCheckpoint,context:LinearContext,changes:boolean) {
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:changes && cursor.watermark!==null?epoch(cursor.watermark):null;
  const since=from===null?null:{gte:new Date(Math.max(0,from-overlapMs)).toISOString()};
  // Comments and attachments do not necessarily move the issue's own updatedAt.
  const filter={and:[teamFilter(project),...since?[{or:[{updatedAt:since},{comments:{some:{updatedAt:since}}},{attachments:{some:{updatedAt:since}}}]}]:[]]};
  const data=read(z.object({issues:connection(z.unknown())}),
    await client.query(issuesQuery,{filter,after:saved?.after??null},z.unknown(),Boolean(saved)));
  const until=saved?.until??client.clock();
  const after=nextCursor(data.issues.pageInfo,saved?.after??null);
  return {...await renderPage(client,project,data.issues.nodes,context),
    next:after?JSON.stringify({after,from,until,project:project.id,changes}):null,
    watermark:changes && after?cursor.watermark:String(until)};
}

export async function readLinearIssue(client:LinearClient,project:SourceProject,identity:SourceIssueIdentity,context:LinearContext) {
  const id=read(linearId,identity.id);
  const data=read(z.object({issue:z.unknown()}),await client.query(issueQuery,{id},z.unknown()));
  if (read(z.object({id:linearId}),data.issue).id!==id) throw invalid();
  const row=(await renderPage(client,project,[data.issue],context)).items[0];
  if (!row) throw invalid();
  return row;
}

export async function linearCutoverIssueIds(client:LinearClient,project:SourceProject) {
  const items=new Set<string>(),seen=new Set<string>();
  let after:string|null=null;
  const shape=z.object({issues:connection(z.object({id:linearId,trashed:z.boolean().nullable(),team:z.object({id:linearId})}))});
  do {
    const page:z.output<typeof shape>=await client.query(cutoverQuery,{filter:teamFilter(project),after},shape,after!==null);
    for (const row of page.issues.nodes) {
      if (row.team.id!==project.id || seen.has(row.id)) throw new SourceFailure('incomplete-search');
      seen.add(row.id);
      if (!row.trashed) items.add(row.id);
    }
    after=nextCursor(page.issues.pageInfo,after);
  } while (after!==null);
  return items;
}

export async function linearPeople(client:LinearClient,project:SourceProject,cursor:string|null) {
  const shape=z.object({team:z.object({members:connection(personShape)})});
  const page=await client.query(membersQuery,{team:read(linearId,project.id),after:cursor},shape,cursor!==null);
  return {items:page.team.members.nodes,next:nextCursor(page.team.members.pageInfo,cursor)};
}

