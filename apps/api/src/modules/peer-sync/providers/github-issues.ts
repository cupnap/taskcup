import {z} from 'zod';
import {parseRecords} from '../project-records';
import type {SourceIssueEnvironment} from '../project-environment';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import {githubStatus} from './github-environment';
import {githubPageSize,pageNumber,type GitHubClient} from './github-http';
import {epicType,GitHubHierarchy,issueTypeId,plainIssueType,subIssueType} from './github-hierarchy';
import {githubProjectValues,type GitHubProjectValues} from './github-project-values';
import {issueShape,isPullRequest,person,userShape,type GitHubIssue} from './github-shapes';
import {githubText,githubTitle} from './github-text';
import {endsPage,renderWithinBudget} from './record-budget';
import {shareAssignees} from './source-assignees';
import {read} from './source-http';
import {mergeState} from './writeback-text';
import {sourceLabels} from './source-labels';

// Issues whose project data is asked for together.
const issueGroup=10;
// Reads from replicas can trail a write. Each window repeats this part of the previous one.
const overlapMs=2*60*1000;

export const githubKey=(project:SourceProject,number:number)=>project.key+'-'+number;

function issueType(issue:GitHubIssue,level:'epic'|'standard'|'subtask',context:SourceRenderContext) {
  if (level==='epic') return {id:epicType.id,name:epicType.name};
  if (level==='subtask') return {id:subIssueType.id,name:subIssueType.name};
  const id=issue.type?issueTypeId(issue.type.id):undefined;
  const known=context.environment?.types;
  if (issue.type && id && (!known || known.some(type=>type.id===id))) return {id,name:issue.type.name};
  return {id:plainIssueType.id,name:plainIssueType.name};
}

type Rendering={project:SourceProject;context:SourceRenderContext;hierarchy:GitHubHierarchy;fields:GitHubProjectValues|undefined};

async function render(issue:GitHubIssue,{project,context,hierarchy,fields}:Rendering):Promise<SourceIssue> {
  const place=await hierarchy.place(issue.number);
  const assignees=(issue.assignees??[]).map(person),{assignee,others}=shareAssignees(assignees);
  const author=issue.user?person(issue.user):null;
  const identity=(number:number)=>({id:String(number),key:githubKey(project,number)});
  const environment:SourceIssueEnvironment|undefined=context.environment && {
    ...context.environment.versions&&{fixVersions:issue.milestone?[String(issue.milestone.id)]:[]},
    ...fields,...others,
  };
  return {id:String(issue.number),key:githubKey(project,issue.number),availability:'available',...environment&&{environment},
    participants:[...author?[author]:[],...assignees],title:githubTitle(issue.title),description:githubText(issue.body),
    created:issue.created_at,updated:issue.updated_at,author,creator:author,assignee,
    type:issueType(issue,place.level,context),status:githubStatus(issue),priority:null,
    parent:place.parent===null?place.outside??null:identity(place.parent),...place.loop&&{parentLoop:true as const},
    ...sourceLabels(issue.labels.map(label=>typeof label==='string'?label:label.name)),comments:issue.comments,attachments:0,worklogs:0,
    links:place.loop && place.loop.parent!==issue.number?[{type:{id:'parent',name:'relates'},inward:false,other:identity(place.loop.parent)}]:[],
    ...mergeState(context,{markup:'markdown',text:issue.body??''})};
}

async function renderPage(client:GitHubClient,project:SourceProject,raw:unknown[],context:SourceRenderContext) {
  const repo=await client.repository(project);
  const parsed=parseRecords(raw.filter(row=>!isPullRequest(row)),row=>read(issueShape,row));
  const hierarchy=new GitHubHierarchy(client,repo.path);
  for (const issue of parsed.items) hierarchy.remember(issue);
  async function group(issues:GitHubIssue[],expired:()=>boolean,nothingBefore:boolean) {
    const fields=context.environment && await githubProjectValues(client,repo,issues.map(issue=>issue.number),context.environment,
      {repeated:context.repeated===true,expired});
    const items:SourceIssue[]=[];
    for (const issue of issues) {
      if (items.length && expired()) break;
      try {items.push(await render(issue,{project,context,hierarchy,fields:await fields?.(issue.number,nothingBefore && !items.length)}));}
      catch (error) {
        if (!items.length || !endsPage(error)) throw error;
        break;
      }
    }
    return {items,problems:[],consumed:items.length};
  }
  const {items,consumed}=await renderWithinBudget(parsed.items,issueGroup,group);
  // Undefined when the whole page is rendered.
  const rendered=consumed<parsed.items.length?parsed.items.slice(0,consumed):undefined;
  return {items,problems:parsed.problems,rendered};
}

export async function readGitHubIssue(client:GitHubClient,project:SourceProject,identity:SourceIssueIdentity,context:SourceRenderContext) {
  const number=issueId(identity.id);
  const {body}=await client.get((await client.repository(project)).path+'/issues/'+number);
  if (isPullRequest(body) || read(issueShape,body).number!==number) throw new SourceFailure('unavailable');
  const [row]=(await renderPage(client,project,[body],context)).items;
  if (!row) throw new SourceFailure('invalid-response');
  return row;
}

export function issueId(id:string) {
  if (!/^[1-9]\d{0,9}$/u.test(id) || Number(id)>2147483647) throw new SourceFailure('unavailable');
  return Number(id);
}

// Issues are read in ascending order of their last change from the last change seen, so an issue created,
// transferred or deleted during the scan cannot shift a page boundary. Issues already seen at the boundary
// second are skipped unless they changed again.
const scanShape=z.object({repo:z.string(),changes:z.boolean(),until:z.number().int().nonnegative(),since:z.string().nullable(),
  page:z.number().int().min(1).max(100000),seen:z.record(z.string().regex(/^\d{1,10}$/u),z.string().max(48))}).strict();
type Scan=z.infer<typeof scanShape>;
const boundary=(time:string)=>new Date(Math.floor(Date.parse(time)/1000)*1000-1000).toISOString().replace('.000Z','Z');

function restore(page:string,project:SourceProject,changes:boolean) {
  try {
    const scan=scanShape.parse(JSON.parse(page));
    if (scan.repo===project.id && scan.changes===changes && (scan.since===null || Number.isFinite(Date.parse(scan.since)))) return scan;
  } catch { /* An expired checkpoint restarts the same committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermarkTime(watermark:string|null) {
  if (watermark===null) return null;
  if (!/^\d{1,15}$/u.test(watermark)) throw new SourceFailure('invalid-cursor');
  return Number(watermark);
}

const changeShape=z.object({number:z.number(),updated_at:z.string()});
const changeKeys=(rows:unknown[])=>Object.fromEntries(rows.flatMap(row=>{
  const parsed=changeShape.safeParse(row);
  return parsed.success?[[String(parsed.data.number),parsed.data.updated_at]]:[];
}));

async function listPage(client:GitHubClient,project:SourceProject,since:string|null,page:number) {
  const params=new URLSearchParams({state:'all',sort:'updated',direction:'asc',per_page:String(githubPageSize),page:String(page)});
  if (since) params.set('since',since);
  const reply=await client.get((await client.repository(project)).path+'/issues?'+params,page>1 || since!==null);
  return {reply,raw:read(z.array(z.unknown()).max(githubPageSize),reply.body)};
}

// Within one busy second the scan pages by offset. Issues read on earlier pages that change again move to the end and
// shift the rest back by as many places, so each later page is read together with the pages before it, back to one that
// starts at an issue already seen (or to the first page), skipping the issues already seen there.
async function scanPage(client:GitHubClient,project:SourceProject,scan:Omit<Scan,'until'> & {until:number|null}) {
  const seenAt=(row:unknown)=>{
    const parsed=changeShape.safeParse(row);
    return parsed.success && scan.seen[String(parsed.data.number)]===parsed.data.updated_at;
  };
  const overlap:unknown[]=[];
  for (let page=scan.page-1;page>=1;page--) {
    const rows=(await listPage(client,project,scan.since,page)).raw;
    overlap.unshift(...rows);
    if (!rows.length || seenAt(rows[0])) break;
  }
  const {reply,raw}=await listPage(client,project,scan.since,scan.page);
  const fresh=[...overlap,...raw].filter((row,index,rows)=>{
    const parsed=changeShape.safeParse(row);
    return !parsed.success || !seenAt(row) &&
      rows.findIndex(other=>changeShape.safeParse(other).data?.number===parsed.data.number)===index;
  });
  const until=scan.until??reply.served??Date.now();
  if (!reply.next || !raw.length) return {raw:fresh,next:null,until};
  const times=raw.map(row=>z.object({updated_at:z.string()}).safeParse(row)).map(row=>row.success?row.data.updated_at:'');
  const last=times.at(-1)!;
  if (!Number.isFinite(Date.parse(last))) throw new SourceFailure('invalid-response');
  const since=boundary(last);
  if (scan.since!==null && Date.parse(since)<=Date.parse(scan.since))
    return {raw:fresh,next:{...scan,until,page:scan.page+1,seen:{...changeKeys(overlap),...changeKeys(raw)}},until};
  const seen=Object.fromEntries(raw.flatMap(row=>{
    const parsed=z.object({number:z.number(),updated_at:z.string()}).safeParse(row);
    return parsed.success && Date.parse(parsed.data.updated_at)>=Date.parse(since)?[[String(parsed.data.number),parsed.data.updated_at]]:[];
  }));
  return {raw:fresh,next:{...scan,until,since,page:1,seen},until};
}

export async function scanGitHubIssues(client:GitHubClient,project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext,changes:boolean) {
  const saved=cursor.page?restore(cursor.page,project,changes):null;
  const from=changes?watermarkTime(cursor.watermark):null;
  const start=from===null?null:new Date(Math.max(0,from-overlapMs)).toISOString().replace(/\.\d{3}Z$/u,'Z');
  const scan=saved??{repo:project.id,changes,until:null,since:start,page:1,seen:{}};
  const page=await scanPage(client,project,scan);
  const {items,problems,rendered}=await renderPage(client,project,page.raw,context);
  // A page read in part is read again without the issues already rendered.
  const next=rendered?{...scan,until:page.until,seen:{...scan.seen,...changeKeys(rendered)}}:page.next;
  const watermark=changes && next?cursor.watermark:String(page.until);
  return {items,problems,next:next?JSON.stringify(next):null,watermark};
}

export async function githubIssueNumbers(client:GitHubClient,project:SourceProject) {
  const numbers=new Set<string>(),pages=new Set<string>();
  let cursor:string|null=null;
  do {
    const scan:Omit<Scan,'until'> & {until:number|null}=cursor?restore(cursor,project,false):{repo:project.id,changes:false,until:null,since:null,page:1,seen:{}};
    const page=await scanPage(client,project,scan);
    for (const row of page.raw) {
      if (isPullRequest(row)) continue;
      numbers.add(String(read(z.object({number:z.number().int().positive()}),row).number));
    }
    cursor=page.next?JSON.stringify(page.next):null;
    if (cursor!==null) {
      if (pages.has(cursor)) throw new SourceFailure('invalid-cursor');
      pages.add(cursor);
    }
  } while (cursor!==null);
  return numbers;
}

export async function githubPeople(client:GitHubClient,project:SourceProject,cursor:string|null) {
  const page=pageNumber(cursor);
  const params=new URLSearchParams({per_page:String(githubPageSize),page:String(page)});
  const reply=await client.get((await client.repository(project)).path+'/assignees?'+params,cursor!==null);
  const parsed=parseRecords(read(z.array(z.unknown()).max(githubPageSize),reply.body),row=>person(read(userShape,row)));
  const items:SourcePerson[]=parsed.items;
  return {items,next:reply.next && items.length?String(page+1):null};
}
