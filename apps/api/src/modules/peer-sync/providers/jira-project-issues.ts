import {parseRecords} from '../project-records';
import {z} from 'zod';
import {SourceFailure,type SourceCheckpoint,type SourceIssue,type SourceIssueIdentity,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import type {PeerTransport} from '../remote-transport';
import {readDescription} from '../remote-content';
import {RemoteRejected} from '../remote-responses';
import {allowsMissingIssueSecurity,securityReadable} from './jira-project-access';
import {convertAdf} from './jira-adf';
import {previewJiraIssueDetails,readBulkPage} from './jira-project-preview';
import {identity,jiraProjectId,personShape,scope} from './jira-project-http';
import {count,identifier,invalid,pageResponse,read,timestamp} from './source-http';

import {jiraReleaseValues} from './jira-environment-releases';
import {jiraFieldValues} from './jira-environment-fields';
import {jiraSprintValues} from './jira-environment-sprints';
import {readableMedia} from './jira-project-details';
const basic=identity.extend({fields:scope});
const value=z.object({id:identifier,name:identifier});
const totals=z.object({total:count});
const fields=scope.extend({summary:z.string().min(1),description:z.unknown(),created:timestamp,updated:timestamp,
  reporter:personShape.nullish(),creator:personShape.nullish(),assignee:personShape.nullish(),status:value,issuetype:value,priority:value.nullable(),
  parent:identity.nullish(),duedate:z.string().date().nullish(),labels:z.array(z.string()),comment:totals,worklog:totals,attachment:z.array(z.unknown()),
  issuelinks:z.array(z.object({type:value,inwardIssue:identity.optional(),outwardIssue:identity.optional()})),
});
const searchFields='project,security,summary,description,duedate,created,updated,creator,reporter,assignee,status,issuetype,priority,parent,labels,comment,worklog,attachment,issuelinks';
function requestedFields(context:SourceRenderContext) {
  if (!context.environment) return searchFields;
  const ids=context.environment.fields?.filter(f=>f.readable!==false).map(f=>f.id)??[];
  const selection=[searchFields,'fixVersions','versions','components',...ids].join(',');
  return selection.length<=3500?selection:'*all';
}
// The issue visibility endpoint accepts up to 100 IDs in one request.
const searchPageSize=100;
// Jira indexes updates asynchronously. Keep a conservative overlap against Jira's own clock.
const indexOverlapMs=15*60*1000;
const response=z.object({issues:z.array(z.unknown()).max(searchPageSize),isLast:z.boolean().optional(),nextPageToken:z.string().min(1).max(4096).nullish(),
  warningMessages:z.array(z.string()).optional()});
const windowShape=z.object({token:z.string().min(1).max(4096),from:count.nullable(),until:count,project:jiraProjectId,changes:z.boolean()}).strict();

function issue(raw:unknown,project:SourceProject,context:SourceRenderContext & {baseUrl:string;allowMissing?:boolean}):SourceIssue {
  const {id,key,fields:visibility}=read(basic,raw);
  if (visibility.project.id!==project.id) return {id,key,availability:'unavailable'};
  if (!securityReadable(visibility.security,Boolean(context.allowMissing))) return {id,key,availability:'restricted',
    ...visibility.security===undefined&&{securityUnknown:true}};
  const f=read(z.object({fields}),raw).fields;
  const description=convertAdf(f.description,context);
  // A pair compares its plain projection independently of the richer document stored by the transfer.
  try {description.pairText=readDescription(f.description);}
  catch (error) {if (!(error instanceof RemoteRejected)) throw error;}
  const rawFields=read(z.object({fields:z.record(z.string(),z.unknown())}),raw).fields;
  const environment=context.environment && {...jiraReleaseValues(rawFields),...jiraFieldValues(rawFields,context.environment,context),
    ...jiraSprintValues(rawFields,context.environment)};
  return {id,key,...environment&&{environment},...f.creator&&{participants:[f.creator]},availability:'available',title:f.summary,description,dueDate:f.duedate??null,created:f.created,updated:f.updated,
    author:f.reporter??null,creator:f.creator??null,assignee:f.assignee??null,type:f.issuetype,status:f.status,priority:f.priority,parent:f.parent??null,labels:f.labels,
    comments:f.comment.total,worklogs:f.worklog.total,attachments:f.attachment.length,links:f.issuelinks.map(link=>{
      const other=link.inwardIssue??link.outwardIssue;
      if (!other || Boolean(link.inwardIssue)===Boolean(link.outwardIssue)) throw invalid();
      return {type:link.type,inward:Boolean(link.inwardIssue),other};
    })};
}

async function renderIssues(transport:PeerTransport,raw:unknown[],project:SourceProject,context:SourceRenderContext) {
  const missing=raw.some(row=>{const parsed=basic.safeParse(row);return parsed.success && parsed.data.fields.security===undefined;});
  const allowMissing=missing && await allowsMissingIssueSecurity(transport,project);
  const rendering={...context,baseUrl:transport.site.baseUrl,allowMissing};
  const parsed=parseRecords(raw,row=>({raw:row,issue:issue(row,project,rendering)}));
  const items=parsed.items.map(row=>row.issue);
  const result={items,problems:parsed.problems};
  if (context.previewDetails) {
    await previewJiraIssueDetails(transport,project,rendering,items,parsed.items.map(row=>row.raw));
    return result;
  }
  const pending=items.filter(i=>i.availability==='available' && i.description.warnings.includes('unmapped-attachment'));
  if (!pending.length || !context.attachmentReferences) return result;
  const references=await context.attachmentReferences(pending.map(i=>i.id));
  for (const [index,row] of items.entries()) {
    const known=references.get(row.id);
    if (!known?.length || row.availability!=='available') continue;
    const attachments=await readableMedia(transport,row,parsed.items[index]!.raw,known);
    if (attachments.size) items[index]=issue(parsed.items[index]!.raw,project,{...rendering,attachments});
  }
  return result;
}

export async function readProjectIssue(transport:PeerTransport,project:SourceProject,identityInput:SourceIssueIdentity,context:SourceRenderContext) {
  const {id}=read(identity,identityInput);
  const raw=await pageResponse(transport,'/issue/'+id+'?fields='+encodeURIComponent(requestedFields(context)));
  if (read(identity,raw).id!==id) throw invalid();
  const row=(await renderIssues(transport,[raw],project,context)).items[0];
  if (!row) throw invalid();
  return row;
}

export async function readProjectIssues(transport:PeerTransport,project:SourceProject,issues:SourceIssueIdentity[],context:SourceRenderContext) {
  const ids=issues.map(issue=>read(jiraProjectId,issue.id));
  const raw=await readBulkPage(transport,'/issue/bulkfetch',{issueIdsOrKeys:ids,fields:requestedFields(context).split(',')});
  if (!raw) return;
  const {issues:rows}=read(z.object({issues:z.array(z.unknown()).max(100)}),raw);
  return (await renderIssues(transport,rows,project,context)).items;
}

function continuation(page:string,project:string,changes:boolean) {
  try {
    const parsed=windowShape.parse(JSON.parse(page));
    if (parsed.project===project && parsed.changes===changes) return parsed;
  } catch { /* An expired checkpoint restarts the same committed window. */ }
  throw new SourceFailure('invalid-cursor');
}

export async function searchIssues(transport:PeerTransport,project:SourceProject,cursor:SourceCheckpoint,
  context:SourceRenderContext,changes:boolean) {
  read(jiraProjectId,project.id);
  const saved=cursor.page?continuation(cursor.page,project.id,changes):null;
  const from=saved?saved.from:cursor.watermark===null?null:offsetTime(cursor.watermark);
  const until=saved?.until??Date.parse(read(z.object({serverTime:timestamp}),await pageResponse(transport,'/serverInfo')).serverTime);
  // A clock correction backward triggers one complete scan. Epoch milliseconds are independent of Jira user time zones.
  const after=changes && from!==null && from<=until?' AND updated >= '+Math.max(0,from-indexOverlapMs):'';
  const jql='project = '+project.id+after+(changes?' AND updated <= '+until:'')+' ORDER BY key ASC';
  const params=new URLSearchParams({jql,fields:requestedFields(context),maxResults:String(searchPageSize)});
  if (saved) params.set('nextPageToken',saved.token);
  const result=read(response,await pageResponse(transport,'/search/jql?'+params,Boolean(saved)));
  const token=nextToken(result,saved?.token??null);
  return {...await renderIssues(transport,result.issues,project,context),
    next:token?JSON.stringify({token,from,until,project:project.id,changes}):null,watermark:changes && token?cursor.watermark:String(until)};
}

function offsetTime(text:string) {
  if (!/^\d{1,15}$/u.test(text)) throw new SourceFailure('invalid-cursor');
  return Number(text);
}

export async function jiraCutoverIssueIds(transport:PeerTransport,project:SourceProject) {
  const params=new URLSearchParams({jql:'project = '+read(jiraProjectId,project.id)+' ORDER BY key ASC',
    fields:'project,security',maxResults:String(searchPageSize)});
  let cursor:string|null=null,allowMissing:boolean|undefined;
  const items=new Set<string>(),seen=new Set<string>(),tokens=new Set<string>();
  do {
    if (cursor!==null) params.set('nextPageToken',cursor);
    const page=read(response,await pageResponse(transport,'/search/jql?'+params,cursor!==null));
    cursor=nextToken(page,cursor);
    for (const raw of page.issues) {
      const row=read(basic,raw);
      if (row.fields.project.id!==project.id || seen.has(row.id)) throw new SourceFailure('incomplete-search');
      seen.add(row.id);
      if (row.fields.security===undefined) {
        allowMissing??=await allowsMissingIssueSecurity(transport,project);
        if (!allowMissing) throw new SourceFailure('incomplete-search');
      }
      if (securityReadable(row.fields.security,Boolean(allowMissing))) items.add(row.id);
    }
    if (cursor!==null) {
      if (tokens.has(cursor)) throw new SourceFailure('invalid-cursor');
      tokens.add(cursor);
    }
  } while (cursor!==null);
  return items;
}

export async function requiresJiraAccessConfirmation(transport:PeerTransport,project:SourceProject) {
  const params=new URLSearchParams({jql:'project = '+read(jiraProjectId,project.id)+' ORDER BY key ASC',
    fields:'project,security',maxResults:String(searchPageSize)});
  let cursor:string|null=null;
  do {
    if (cursor!==null) params.set('nextPageToken',cursor);
    const result=read(response,await pageResponse(transport,'/search/jql?'+params,cursor!==null));
    const next=nextToken(result,cursor);
    if (result.issues.some(raw=>{
      const row=basic.safeParse(raw);
      return row.success && row.data.fields.project.id===project.id && row.data.key.startsWith(project.key+'-') &&
        row.data.fields.security===undefined;
    })) return !await allowsMissingIssueSecurity(transport,project);
    cursor=next;
  } while (cursor!==null);
  return false;
}

// Enumerate project participants through the same visibility-filtered search. The assignable-user
// picker filters only Jira's first thousand users and excludes inactive historical authors.
export async function projectPeople(transport:PeerTransport,project:SourceProject,cursor:string|null) {
  const params=new URLSearchParams({jql:'project = '+read(jiraProjectId,project.id)+' ORDER BY key ASC',
    fields:'project,security,creator,assignee,reporter',maxResults:String(searchPageSize)});
  if (cursor) params.set('nextPageToken',cursor);
  const result=read(response,await pageResponse(transport,'/search/jql?'+params,Boolean(cursor)));
  const next=nextToken(result,cursor);
  const people=new Map<string,SourcePerson>();
  const missing=result.issues.some(row=>read(basic,row).fields.security===undefined);
  const allowMissing=missing && await allowsMissingIssueSecurity(transport,project);
  for (const raw of result.issues) {
    const {fields:visibility}=read(basic,raw);
    if (visibility.project.id!==project.id || !securityReadable(visibility.security,allowMissing)) continue;
    const {fields:f}=read(z.object({fields:z.object({creator:personShape.nullish(),reporter:personShape.nullish(),assignee:personShape.nullish()})}),raw);
    for (const person of [f.creator,f.reporter,f.assignee]) if (person) people.set(person.id,person);
  }
  return {items:[...people.values()],next};
}
function nextToken(page:z.infer<typeof response>,previous:string|null) {
  if (page.warningMessages?.length) throw new SourceFailure('incomplete-search');
  const token=page.nextPageToken??null;
  if ((token!==null && token===previous) || (page.isLast===false && !token) || (page.isLast===true && token)) throw invalid();
  return token;
}
