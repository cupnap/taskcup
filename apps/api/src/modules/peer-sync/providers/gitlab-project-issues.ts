import {z} from 'zod';
import {parseRecords} from '../project-records';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import {rejectedRecord} from '../project-reports';
import {count,invalid,read} from './source-http';
import {gitlabProjectId,type GitLabClient} from './gitlab-project-http';
import {issueScope,issueShape,linkShape,workItemId,type GitLabIssue} from './gitlab-project-shapes';
import {gitlabIid,gitlabIssueKey,linkedIssueKey,projectPath,type GitLabProject} from './gitlab-project-scope';
import {gitlabIssueEnvironment,issueSeverity,issueStatus,issueType} from './gitlab-project-environment';
import {convertMarkdown,gitlabAddress,uploadReferences,type MarkdownContext} from './gitlab-markdown';
import {renderWithinBudget} from './record-budget';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';
import {shareAssignees} from './source-assignees';

export type GitLabSource={client:GitLabClient;directory:(project:Pick<SourceProject,'id'>)=>Promise<GitLabProject>};
type Available=Extract<SourceIssue,{availability:'available'}>;
type Row={raw:Record<string,unknown>;issue:GitLabIssue};

// GitLab commits issue updates synchronously; the overlap absorbs the gap between its Date header and database clock.
const overlapMs=5*60_000;
const hierarchyBatch=20;
// Link lists are read for this many issues at a time, in parallel.
const linkGroup=5;
const created=z.string().max(48).refine(value=>Number.isFinite(Date.parse(value)));
const windowShape=z.object({page:z.number().int().min(1).max(999_999_999),from:count.nullable(),until:count,project:gitlabProjectId,changes:z.boolean(),
  after:created.nullable(),seen:z.array(gitlabProjectId).max(1000)}).strict();
type IssueWindow=z.output<typeof windowShape>;

export function issuesPath(project:Pick<SourceProject,'id'>) {
  return projectPath(project.id)+'/issues';
}

export function uploadScope(source:GitLabSource,project:Pick<SourceProject,'id'>,info:GitLabProject):Omit<MarkdownContext,'issueKey'|'files'> {
  return {projectId:project.id,baseUrl:source.client.site.baseUrl,webUrl:info.webUrl};
}

export async function issueFiles(context:SourceRenderContext,issueIds:string[]) {
  const result=new Map<string,Map<string,string>>();
  if (!issueIds.length || !context.attachmentReferences) return result;
  for (const [issue,references] of await context.attachmentReferences(issueIds)) {
    const files=new Map<string,string>();
    for (const {reference,localId} of references) files.set(reference.toLowerCase(),localId);
    result.set(issue,files);
  }
  return result;
}

// https://docs.gitlab.com/api/issue_links/ returns every visible relation of one issue in a single response.
async function issueLinks(source:GitLabSource,project:SourceProject,issue:GitLabIssue):Promise<Available['links']> {
  const rows=read(z.array(linkShape),await source.client.get(issuesPath(project)+'/'+String(issue.iid)+'/links'));
  return rows.map(row=>{
    const other={id:String(row.id),key:String(row.project_id)===project.id?gitlabIssueKey(project,row.iid):linkedIssueKey(row.web_url,row.iid)};
    if (row.link_type==='relates_to') return {type:{id:'relates_to',name:'relates'},inward:row.id<issue.id,other};
    return {type:{id:'blocks',name:'blocks'},inward:row.link_type==='is_blocked_by',other};
  });
}

const hierarchy=z.record(z.string(),z.object({widgets:z.array(z.record(z.string(),z.unknown())).nullish()}).nullable());
const parentShape=z.object({id:workItemId,iid:z.string().regex(/^[1-9]\d{0,9}$/u),reference:z.string().max(4096)});

// Tasks are children in the work item hierarchy, which REST issues do not expose.
// https://docs.gitlab.com/api/graphql/reference/ WorkItemWidgetHierarchy.parent
async function taskParents(source:GitLabSource,project:SourceProject,info:GitLabProject,tasks:GitLabIssue[]) {
  const parents=new Map<string,SourceIssueIdentity>(),unknown=new Set<string>();
  for (let start=0;start<tasks.length;start+=hierarchyBatch) {
    const batch=tasks.slice(start,start+hierarchyBatch);
    const query='query('+batch.map((_task,index)=>'$w'+String(index)+':WorkItemID!').join(',')+'){'+batch.map((_task,index)=>
      'w'+String(index)+':workItem(id:$w'+String(index)+'){widgets{... on WorkItemWidgetHierarchy{parent{id iid reference(full:true)}}}}').join(' ')+'}';
    const variables=Object.fromEntries(batch.map((task,index)=>['w'+String(index),'gid://gitlab/WorkItem/'+String(task.id)]));
    const {data,failed}=await source.client.graphqlParts(query,variables,hierarchy);
    for (const [index,task] of batch.entries()) {
      if (failed.has('w'+String(index))) {unknown.add(String(task.id));continue;}
      const widget=data['w'+String(index)]?.widgets?.find(row=>Object.hasOwn(row,'parent'));
      if (!widget?.parent) continue;
      const parent=read(parentShape,widget.parent);
      // A parent in another project is known by its full reference: group/project#7.
      parents.set(String(task.id),{id:parent.id,key:parent.reference===info.path+'#'+parent.iid?gitlabIssueKey(project,parent.iid):parent.reference});
    }
  }
  return {parents,unknown};
}

function render(row:Row,project:SourceProject,scope:Omit<MarkdownContext,'issueKey'|'files'>,context:SourceRenderContext,
  extra:{files?:ReadonlyMap<string,string>;links:Available['links'];parent:SourceIssueIdentity|null}):Available {
  const {issue,raw}=row,key=gitlabIssueKey(project,issue.iid);
  const description={...convertMarkdown(issue.description,{...scope,issueKey:key,files:extra.files}),pairText:issue.description??''};
  const assignees=issue.assignees??(issue.assignee?[issue.assignee]:[]),{assignee,others}=shareAssignees(assignees);
  const participants=[issue.author,...assignees,issue.closed_by].filter((person):person is SourcePerson=>person!=null);
  const files=uploadReferences(issue.description,scope).length;
  return {id:String(issue.id),key,availability:'available',...context.environment&&{environment:{...gitlabIssueEnvironment(raw,issue,context.environment),...others}},
    participants,title:issue.title,description,created:issue.created_at,updated:issue.updated_at,author:issue.author??null,
    assignee,type:issueType(issue),status:issueStatus(issue),priority:issueSeverity(issue),parent:extra.parent,...sourceLabels(issue.labels),
    dueDate:issue.due_date??null,comments:issue.user_notes_count,attachments:files || (issue.user_notes_count?1:0),
    worklogs:issue.time_stats.total_time_spent!==0?1:0,links:extra.links,...mergeState(context,{markup:'markdown',text:issue.description??'',address:gitlabAddress(scope)})};
}

export async function renderIssues(source:GitLabSource,raw:unknown[],project:SourceProject,context:SourceRenderContext) {
  const info=await source.directory(project),scope=uploadScope(source,project,info);
  const parsed=parseRecords(raw,(value):Row|Exclude<SourceIssue,Available>=>{
    const visible=read(issueScope,value);
    const identity={id:String(visible.id),key:gitlabIssueKey(project,visible.iid)};
    // A moved issue lives in another project now; its closed original is not this project's issue any more.
    if (String(visible.project_id)!==project.id || visible.moved_to_id) return {...identity,availability:'unavailable' as const};
    if (visible.confidential) return {...identity,availability:'restricted' as const};
    return {raw:read(z.record(z.string(),z.unknown()),value),issue:read(issueShape,value)};
  });
  const rows=parsed.items.filter((item):item is Row=>'issue' in item);
  const tasks=rows.filter(row=>issueType(row.issue).id==='task').map(row=>row.issue);
  const {parents,unknown}=tasks.length?await taskParents(source,project,info,tasks):{parents:new Map<string,SourceIssueIdentity>(),unknown:new Set<string>()};
  const withFiles=context.previewDetails?[]:rows.filter(row=>uploadReferences(row.issue.description,scope).length)
    .map(row=>String(row.issue.id));
  const files=await issueFiles(context,withFiles);
  const problems=[...parsed.problems];
  const items=await Promise.all(parsed.items.map(async(item):Promise<SourceIssue|undefined>=>{
    if (!('issue' in item)) return item;
    const id=String(item.issue.id);
    // Without its hierarchy a task would lose its parent: it waits for the next read.
    if (unknown.has(id)) {problems.push(rejectedRecord(id,invalid()));return;}
    const links=context.previewDetails?[]:await issueLinks(source,project,item.issue);
    return render(item,project,scope,context,{files:files.get(id),links,parent:parents.get(id)??null});
  }));
  return {items:items.filter((item):item is SourceIssue=>item!==undefined),problems};
}

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An unreadable checkpoint restarts the same committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermarkTime(text:string) {
  if (!/^\d{1,15}$/u.test(text)) throw new SourceFailure('invalid-cursor');
  return Number(text);
}

const rowKey=(row:unknown)=>{
  const parsed=z.object({id:z.number(),created_at:created}).safeParse(row);
  return parsed.success?{id:String(parsed.data.id),created:parsed.data.created_at}:null;
};

// Issues are read in created order from the last creation time seen (created_after is inclusive), so an issue
// deleted or moved during the scan cannot shift a later one past a page boundary. Issues already seen at the
// boundary are skipped. An edit never moves an issue in this order.
// https://docs.gitlab.com/api/issues/#list-project-issues
async function issueWindow(source:GitLabSource,project:SourceProject,scan:Omit<IssueWindow,'until'> & {until:number|null}) {
  const params=new URLSearchParams({scope:'all',order_by:'created_at',sort:'asc'});
  if (scan.changes && scan.from!==null) params.set('updated_after',new Date(Math.max(0,scan.from-overlapMs)).toISOString());
  if (scan.after!==null) params.set('created_after',scan.after);
  const page=await source.client.page(issuesPath(project),params,scan.page);
  const seen=new Set(scan.seen);
  const rows=page.rows.filter(row=>{
    const key=rowKey(row);
    return !key || !seen.has(key.id) || key.created!==scan.after;
  });
  const until=scan.until??page.served;
  if (page.next===null || !page.rows.length) return {rows,next:null,until};
  const last=rowKey(page.rows.at(-1));
  if (!last) throw invalid();
  if (last.created===scan.after) return {rows,next:{...scan,until,page:page.next},until};
  const boundary=page.rows.map(rowKey).filter(key=>key?.created===last.created).map(key=>key!.id);
  if (boundary.length>1000) throw invalid();
  return {rows,next:{...scan,until,page:1,after:last.created,seen:boundary},until};
}

// A page cut short by the record budget resumes after the last issue it delivered, by creation time and the issues seen at it.
function resumeAfter(scan:Parameters<typeof issueWindow>[2],until:number,delivered:unknown[]):IssueWindow {
  const keys=delivered.map(rowKey),last=keys.at(-1);
  if (!last) throw invalid();
  const same=keys.filter(key=>key?.created===last.created).map(key=>key!.id);
  if (last.created===scan.after) return {...scan,until,seen:[...new Set([...scan.seen,...same])]};
  return {...scan,until,page:1,after:last.created,seen:same};
}

export async function searchIssues(source:GitLabSource,project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext,changes:boolean) {
  read(gitlabProjectId,project.id);
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:changes && cursor.watermark!==null?watermarkTime(cursor.watermark):null;
  const scan=saved??{page:1,from,until:null,project:project.id,changes,after:null,seen:[]};
  const page=await issueWindow(source,project,scan);
  const rendered=await renderWithinBudget(page.rows,linkGroup,rows=>renderIssues(source,rows,project,context));
  const window=rendered.consumed<page.rows.length?resumeAfter(scan,page.until,page.rows.slice(0,rendered.consumed)):page.next;
  if (window && window.seen.length>1000) throw invalid();
  const next=window===null?null:JSON.stringify(window);
  return {items:rendered.items,problems:rendered.problems,next,watermark:changes && next?cursor.watermark:String(page.until)};
}

export async function readGitLabIssue(source:GitLabSource,project:SourceProject,identity:SourceIssueIdentity,context:SourceRenderContext) {
  const raw=await source.client.get(issuesPath(project)+'/'+String(gitlabIid(project,identity.key)));
  if (String(read(issueScope,raw).id)!==identity.id) throw new SourceFailure('unavailable');
  const row=(await renderIssues(source,[raw],project,context)).items[0];
  if (!row) throw invalid();
  return row;
}

export async function gitlabCutoverIssueIds(source:GitLabSource,project:SourceProject) {
  const ids=new Set<string>(),seen=new Set<string>(),windows=new Set<string>();
  let scan:Parameters<typeof issueWindow>[2]|null={page:1,from:null,until:null,project:project.id,changes:false,after:null,seen:[]};
  while (scan) {
    const page:Awaited<ReturnType<typeof issueWindow>>=await issueWindow(source,project,scan);
    for (const raw of page.rows) {
      const row=issueScope.safeParse(raw);
      if (!row.success || String(row.data.project_id)!==project.id || seen.has(String(row.data.id))) throw new SourceFailure('incomplete-search');
      seen.add(String(row.data.id));
      if (!row.data.confidential) ids.add(String(row.data.id));
    }
    scan=page.next;
    if (scan) {
      const key=JSON.stringify(scan);
      if (windows.has(key)) throw new SourceFailure('incomplete-search');
      windows.add(key);
    }
  }
  return ids;
}
