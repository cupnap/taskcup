import {z} from 'zod';
import {parseRecords} from '../project-records';
import {rejectedRecord} from '../project-reports';
import {SourceFailure,type RecordProblem,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourcePerson,type SourceProject,type SourceRenderContext} from '../project-source';
import {read,timestamp} from './source-http';
import {pageNumber} from './gitlab-project-http';
import {graphUserShape,issueShape,noteShape,privateNote,timelogId,type GitLabIssue,type GitLabNote} from './gitlab-project-shapes';
import {gitlabIid} from './gitlab-project-scope';
import {issueFiles,issuesPath,uploadScope,type GitLabSource} from './gitlab-project-issues';
import {uploadId} from './upload-id';
import {convertMarkdown,uploadPath,uploadReferences,type UploadReference} from './gitlab-markdown';

export type GitLabFile=UploadReference & {id:string;size:number;mediaType:string;created:string;author:SourcePerson|null;
  publicCommentIds:string[];issueBody:boolean;restricted:boolean};
export type GitLabInventory={files:Map<string,GitLabFile>;problems:RecordProblem[]};

const notesParams=()=>new URLSearchParams({sort:'asc',order_by:'created_at'});

// Read the issue after its details: a move or a confidentiality change in flight invalidates the details response.
export async function visibleIssue(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity):Promise<GitLabIssue> {
  const row=read(issueShape,await source.client.get(issuesPath(project)+'/'+String(gitlabIid(project,issue.key))));
  if (String(row.id)!==issue.id || String(row.project_id)!==project.id || row.confidential) throw new SourceFailure('unavailable');
  return row;
}

function notesPath(project:SourceProject,issue:SourceIssueIdentity) {
  return issuesPath(project)+'/'+String(gitlabIid(project,issue.key))+'/notes';
}

async function commentPage(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null,context:SourceRenderContext) {
  const page=await source.client.page(notesPath(project,issue),notesParams(),pageNumber(cursor));
  await visibleIssue(source,project,issue);
  const info=await source.directory(project);
  const files=(await issueFiles(context,[issue.id])).get(issue.id);
  const scope={...uploadScope(source,project,info),issueKey:issue.key,files};
  const parsed=parseRecords<SourceItem|null>(page.rows,raw=>{
    const note=read(noteShape,raw);
    if (note.system) return null;
    const restricted=privateNote(note);
    return {kind:'comment',id:String(note.id),created:note.created_at,updated:note.updated_at,author:restricted?null:note.author??null,
      restricted,body:restricted?{text:'',warnings:[]}:convertMarkdown(note.body,scope)};
  });
  return {items:parsed.items.filter((item):item is SourceItem=>item!==null),problems:parsed.problems,next:page.next===null?null:String(page.next)};
}

const timelogs=z.object({issue:z.object({timelogs:z.object({pageInfo:z.object({hasNextPage:z.boolean(),endCursor:z.string().max(4096).nullish()}),
  nodes:z.array(z.unknown()).max(100)})}).nullable()});
// Timelog.spentAt is nullable in the schema; createdAt is not.
const timelog=z.object({id:timelogId,spentAt:timestamp.nullish(),createdAt:timestamp,timeSpent:z.number().int().safe(),summary:z.string().max(1_100_000).nullish(),user:graphUserShape.nullish()});
const timelogQuery='query($id:IssueID!,$after:String){issue(id:$id){timelogs(first:100,after:$after){pageInfo{hasNextPage endCursor}'+
  'nodes{id spentAt createdAt timeSpent summary user{id username name state}}}}}';

// REST exposes only totals; individual time entries live in GraphQL.
// https://docs.gitlab.com/api/graphql/reference/ Issue.timelogs and Timelog.
async function worklogPage(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null) {
  if (cursor!==null && (!cursor || cursor.length>4096)) throw new SourceFailure('invalid-cursor');
  const data=await source.client.graphql(timelogQuery,{id:'gid://gitlab/Issue/'+issue.id,after:cursor},timelogs);
  if (!data.issue) throw new SourceFailure('unavailable');
  await visibleIssue(source,project,issue);
  const {pageInfo,nodes}=data.issue.timelogs;
  const problems:RecordProblem[]=[];
  const parsed=parseRecords<SourceItem|null>(nodes,raw=>{
    const entry=read(timelog,raw);
    if (entry.timeSpent<0) {problems.push({id:entry.id,reason:'negative-worklog'});return null;}
    const started=entry.spentAt??entry.createdAt;
    return {kind:'worklog',id:entry.id,created:started,updated:started,started,seconds:entry.timeSpent,
      author:entry.user??null,restricted:false,body:{text:entry.summary??'',warnings:[]}};
  });
  if (pageInfo.hasNextPage && !pageInfo.endCursor) throw new SourceFailure('invalid-response');
  return {items:parsed.items.filter((item):item is SourceItem=>item!==null),problems:[...parsed.problems,...problems],next:pageInfo.hasNextPage?pageInfo.endCursor!:null};
}

async function allNotes(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity) {
  const notes:GitLabNote[]=[];
  for await (const raw of source.client.all(notesPath(project,issue),notesParams())) notes.push(read(noteShape,raw));
  return notes.filter(note=>!note.system);
}

function contentLength(headers:Record<string,string|string[]|undefined>) {
  const value=headers['content-length'];
  return typeof value==='string' && /^\d{1,15}$/u.test(value)?Number(value):undefined;
}

// Uploads are referenced from Markdown. A file is public when the description or a public note links it.
// https://docs.gitlab.com/api/project_markdown_uploads/ — download by secret and filename (GitLab 17.4+).
export async function attachmentInventory(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity):Promise<GitLabInventory> {
  const notes=await allNotes(source,project,issue);
  const current=await visibleIssue(source,project,issue);
  const scope=uploadScope(source,project,await source.directory(project));
  const records=[{id:null,body:current.description,author:current.author??null,created:current.created_at,private:false},
    ...notes.map(note=>({id:String(note.id),body:note.body,author:note.author??null,created:note.created_at,private:privateNote(note)}))];
  const files=new Map<string,GitLabFile>(),problems:RecordProblem[]=[];
  for (const record of records) for (const reference of uploadReferences(record.body,scope)) {
    const id=uploadId(reference.secret);
    let file=files.get(id);
    if (!file) {
      file={...reference,id,size:0,mediaType:'application/octet-stream',created:record.created,author:record.private?null:record.author,
        publicCommentIds:[],issueBody:false,restricted:true};
      files.set(id,file);
    }
    if (record.id===null) file.issueBody=true;
    else if (!record.private) file.publicCommentIds.push(record.id);
    if (!record.private && (file.restricted || Date.parse(record.created)<Date.parse(file.created))) {
      file.created=record.created;
      file.author=record.author;
    }
    file.restricted=!file.issueBody && !file.publicCommentIds.length;
  }
  for (const file of files.values()) {
    if (file.restricted) continue;
    try {
      const headers=await source.client.headers(uploadPath(project.id,file));
      const size=contentLength(headers);
      if (size===undefined) {problems.push(rejectedRecord(file.id,new SourceFailure('invalid-response')));files.delete(file.id);continue;}
      file.size=size;
      const type=String(headers['content-type']??'').split(';')[0]!.trim().toLowerCase();
      if (/^[a-z0-9!#$&^_.+-]{1,127}\/[a-z0-9!#$&^_.+-]{1,127}$/u.test(type)) file.mediaType=type;
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.reason!=='unavailable') throw error;
      problems.push({id:file.id,reason:'unavailable'});
      files.delete(file.id);
    }
  }
  return {files,problems};
}

export function attachmentItem(file:GitLabFile,context?:SourceRenderContext):SourceItem {
  return {kind:'attachment',id:file.id,name:file.filename,size:file.size,mediaType:file.mediaType,created:file.created,updated:file.created,
    author:file.author,...file.restricted&&{restricted:true,confirmedPrivate:true as const},
    ...(file.publicCommentIds.length || context?.ownedFileReferences?.has(file.id))&&{publicCommentIds:file.publicCommentIds},
    ...file.issueBody&&{issueBody:true as const}};
}

export async function gitlabDetailPage(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],
  cursor:string|null,context:SourceRenderContext,onInventory?:(inventory:GitLabInventory)=>void):Promise<SourcePage<SourceItem>> {
  if (kind==='comment') return commentPage(source,project,issue,cursor,context);
  if (kind==='worklog') return worklogPage(source,project,issue,cursor);
  if (cursor!==null) throw new SourceFailure('invalid-cursor');
  const inventory=await attachmentInventory(source,project,issue);
  onInventory?.(inventory);
  return {items:[...inventory.files.values()].map(file=>attachmentItem(file,context)),problems:inventory.problems,next:null};
}

export async function gitlabHiddenDetailIds(source:GitLabSource,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]) {
  const hidden=new Set<string>();
  if (kind==='worklog') {
    const present=new Set<string>();
    let cursor:string|null=null;
    do {
      const page:SourcePage<SourceItem>=await worklogPage(source,project,issue,cursor);
      for (const item of page.items) present.add(item.id);
      for (const problem of page.problems??[]) present.add(problem.id);
      cursor=page.next;
    } while (cursor!==null);
    for (const id of ids) if (!present.has(id)) hidden.add(id);
    return hidden;
  }
  for (const id of ids) {
    if (!/^[1-9]\d{0,18}$/u.test(id)) {hidden.add(id);continue;}
    try {
      const note=read(noteShape,await source.client.get(notesPath(project,issue)+'/'+id));
      if (String(note.id)!==id || note.system || privateNote(note)) hidden.add(id);
    } catch (error) {
      if (!(error instanceof SourceFailure) || error.reason!=='unavailable') throw error;
      hidden.add(id);
    }
  }
  if (hidden.size) await visibleIssue(source,project,issue);
  return hidden;
}
