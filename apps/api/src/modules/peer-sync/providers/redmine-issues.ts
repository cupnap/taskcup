import {z} from 'zod';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourceIssuePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {embeddedFiles,issueItems,knownReferences} from './redmine-details';
import {issueType} from './redmine-environment';
import {redmineFieldValues} from './redmine-fields';
import {invalid,issueKey,read,redmineId,redmineMeta,redmineProjectId,redmineRecords,redmineSecond,type RedmineTransport} from './redmine-http';
import {redmineLinks} from './redmine-links';
import {resolveParents} from './redmine-parents';
import {fetchIssue,issueAvailability,issueId,issueShape,movedSince,readVisibility,subtree,type RedmineIssue} from './redmine-records';
import {redmineFormat,redmineText} from './redmine-text';
import {renderWithinBudget} from './record-budget';
import {mergeState} from './writeback-text';

// Each listed issue is read again with its journals, so a page stays well within the request timeout.
const pageSize=25;
// Each issue is read on its own; a page stops at the record budget after a group.
const recordGroup=5;
const scanSize=100;
// Redmine stamps updated_on before its transaction commits. Overlap windows on the Redmine clock.
const overlapMs=5*60*1000;
const listShape=redmineMeta.extend({issues:z.array(z.unknown())});
const listed=z.object({id:redmineId,project:z.object({id:redmineId}).optional(),is_private:z.boolean().optional(),parent:z.object({id:redmineId}).optional()});
const windowShape=z.object({after:z.number().int().nonnegative(),from:z.string().nullable(),until:z.string(),project:z.string(),changes:z.boolean()}).strict();

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An expired checkpoint restarts the committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

function watermarkTime(text:string) {
  const time=Date.parse(text);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(text) || !Number.isFinite(time)) throw new SourceFailure('invalid-cursor');
  return time;
}

// https://www.redmine.org/projects/redmine/wiki/Rest_Issues#Listing-issues: closed issues need status_id=*,
// subproject issues are excluded and an id lower bound pages by key instead of by a shifting offset.
async function listIssues(transport:RedmineTransport,project:SourceProject,after:number,limit:number,updatedSince?:string|null,hasCursor=false) {
  const params=new URLSearchParams({project_id:redmineProjectId(project),subproject_id:'!*',status_id:'*',sort:'id',limit:String(limit),issue_id:'>='+String(after+1)});
  if (updatedSince) params.set('updated_on','>='+updatedSince);
  const data=read(listShape,await transport.json('/issues.json?'+params,hasCursor));
  const rows=data.issues.map(row=>read(listed,row));
  if (rows.length>limit || rows.some((row,index)=>Number(row.id)<=after || index>0 && Number(row.id)<=Number(rows[index-1]!.id))) throw invalid();
  if (!rows.length && data.total_count>0) throw new SourceFailure('retry');
  return {rows,more:data.total_count>rows.length};
}

type Rendering=SourceRenderContext & {parents:Map<string,string|null>;files?:Map<string,string>};

export function renderIssue(raw:unknown,project:SourceProject,context:Rendering):SourceIssue {
  const visibility=readVisibility(raw);
  const key=issueKey(project.key,visibility.id);
  const availability=issueAvailability(visibility,project);
  if (availability==='unknown') return {id:visibility.id,key,availability:'restricted',securityUnknown:true};
  if (availability!=='available') return {id:visibility.id,key,availability};
  const issue:RedmineIssue=read(issueShape,raw);
  const items=issueItems(raw);
  const embedding={projectKey:project.key,files:embeddedFiles(items.attachments),...context.files && {attachments:context.files}};
  const parentId=issue.parent?context.parents.get(issue.parent.id)??null:null;
  const environment=context.environment && {...redmineFieldValues(issue,context.environment),
    ...issue.fixed_version&&{fixVersions:[issue.fixed_version.id]},...issue.category&&{components:[issue.category.id]}};
  return {id:issue.id,key,availability:'available',title:issue.subject,description:redmineText(issue.description,embedding),
    created:issue.created_on,updated:issue.updated_on,author:issue.author??null,creator:issue.author??null,assignee:issue.assigned_to??null,
    type:issueType(issue.tracker,parentId!==null),status:{id:issue.status.id,name:issue.status.name},priority:issue.priority??null,
    parent:parentId===null?null:{id:parentId,key:issueKey(project.key,parentId)},labels:[],dueDate:issue.due_date,
    comments:items.comments.length,attachments:items.attachments.length,worklogs:issue.spent_hours?1:0,
    ...redmineLinks(issue.id,issue.relations??[],project.key),
    ...environment&&{environment},...mergeState(context,{markup:redmineFormat(issue.description)??'markdown-or-textile',text:issue.description??''}),
    ...context.previewDetails&&{previewItems:{comment:items.comments,attachment:items.attachments}},
  };
}

const include='journals,attachments,relations,children';

async function fetchRows(transport:RedmineTransport,ids:string[]) {
  const fetched:{id:string;raw:unknown}[]=[];
  for (const id of ids) fetched.push({id,raw:await fetchIssue(transport,id,include)});
  return fetched;
}

// A destination subtask hangs from the top-level ancestor. When an issue moves, changes privacy or leaves the project,
// its subtasks keep their own update time, so they are read with it and placed first: they leave the issue before it becomes a subtask.
async function withSubtasks(transport:RedmineTransport,fetched:{id:string;raw:unknown}[],since:string|null) {
  if (since===null) return fetched;
  const known=new Set(fetched.map(row=>row.id));
  const wanted=[...new Set(fetched.flatMap(row=>row.raw!==undefined && movedSince(row.raw,since)?subtree(row.raw):[]))].filter(id=>!known.has(id));
  return [...(await fetchRows(transport,wanted)).filter(row=>row.raw!==undefined),...fetched];
}

async function readRows(transport:RedmineTransport,project:SourceProject,ids:string[],context:SourceRenderContext,since:string|null=null) {
  const fetched=await withSubtasks(transport,await fetchRows(transport,ids),since);
  const present=fetched.filter(row=>row.raw!==undefined);
  const parents=await resolveParents(transport,project,present.map(row=>row.raw));
  const missing=fetched.filter(row=>row.raw===undefined).map(({id}):SourceIssue=>({id,key:issueKey(project.key,id),availability:'unavailable'}));
  const rendered=redmineRecords(present.map(row=>row.raw),raw=>renderIssue(raw,project,{...context,parents}));
  const waiting=rendered.items.filter(issue=>issue.availability==='available' && issue.description.warnings.includes('unmapped-attachment'));
  if (waiting.length && context.attachmentReferences && !context.previewDetails) {
    const references=await context.attachmentReferences(waiting.map(issue=>issue.id));
    for (const [index,issue] of rendered.items.entries()) {
      const raw=present.find(row=>row.id===issue.id)?.raw;
      const files=raw===undefined?undefined:knownReferences(raw,references.get(issue.id));
      if (files?.size) rendered.items[index]=renderIssue(raw,project,{...context,parents,files});
    }
  }
  return {items:[...rendered.items,...missing],problems:rendered.problems};
}

export async function redmineIssues(transport:RedmineTransport,project:SourceProject,cursor:SourceCheckpoint,
  context:SourceRenderContext,changes:boolean):Promise<SourceIssuePage> {
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:changes && cursor.watermark!==null?redmineSecond(Math.max(0,watermarkTime(cursor.watermark)-overlapMs)):null;
  const page=await listIssues(transport,project,saved?.after??0,pageSize,from,Boolean(saved));
  const until=saved?.until??redmineSecond(transport.clock);
  const ids=page.rows.map(row=>row.id);
  const result=await renderWithinBudget(ids,recordGroup,group=>readRows(transport,project,group,context,changes?from:null));
  const cut=result.consumed<ids.length,last=ids[result.consumed-1];
  const next=(page.more || cut) && last?JSON.stringify({after:Number(last),from,until,project:project.id,changes}):null;
  return {items:result.items,problems:result.problems,next,watermark:changes && next?cursor.watermark:until};
}

export async function readRedmineIssues(transport:RedmineTransport,project:SourceProject,issues:SourceIssueIdentity[],context:SourceRenderContext) {
  return (await readRows(transport,project,issues.map(issueId),context)).items;
}

export async function readRedmineIssue(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext) {
  const id=issueId(issue);
  const {items:[row]}=await readRows(transport,project,[id],context);
  if (!row) throw invalid();
  if (row.availability==='unavailable') throw new SourceFailure('unavailable');
  return row;
}

export async function redmineCutoverIssueIds(transport:RedmineTransport,project:SourceProject) {
  const items=new Set<string>();
  let after=0;
  for (;;) {
    const page=await listIssues(transport,project,after,scanSize);
    for (const row of page.rows) {
      const availability=issueAvailability(row,project);
      if (availability==='unknown') throw new SourceFailure('incomplete-search');
      if (availability==='available') items.add(row.id);
    }
    const last=page.rows.at(-1);
    if (!page.more || !last) return items;
    after=Number(last.id);
  }
}
