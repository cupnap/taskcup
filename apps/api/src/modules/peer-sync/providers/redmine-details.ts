import {z} from 'zod';
import {SourceFailure,type SourceAttachmentReference,type SourceIssueIdentity,type SourceItem,type SourcePage,type SourceProject,type SourceRenderContext} from '../project-source';
import {invalid,read,redmineId,redmineMeta,redminePerson,redmineRecords,redmineTime,type RedmineTransport} from './redmine-http';
import {attachmentShape,commentNotes,issueId,journalShape,privateAttachmentIds,requireVisibleIssue,type RedmineAttachment,type RedmineJournal} from './redmine-records';
import {redmineText,type RedmineEmbedding} from './redmine-text';
import {typedWorklog} from './worklog-type';

type Attachment=Extract<SourceItem,{kind:'attachment'}>;
const pageSize=100;
const timeEntry=z.object({id:redmineId,issue:z.object({id:redmineId}).optional(),user:redminePerson.optional(),
  activity:z.object({name:z.string().nullish()}).nullish(),hours:z.number().positive(),comments:z.string().nullable().optional(),spent_on:z.string().date(),created_on:redmineTime,updated_on:redmineTime});
const timeEntries=redmineMeta.extend({time_entries:z.array(z.unknown()).max(pageSize)});
const issueDetails=z.object({journals:z.array(z.unknown()).optional(),attachments:z.array(z.unknown()).optional()});

export function commentItem(journal:RedmineJournal,embedding?:RedmineEmbedding):SourceItem {
  const restricted=Boolean(journal.private_notes);
  return {kind:'comment',id:journal.id,author:restricted?null:journal.user??null,created:journal.created_on,
    updated:journal.updated_on??journal.created_on,restricted,body:restricted?{text:'',warnings:[]}:redmineText(journal.notes,embedding)};
}

// Text embeds only files that the whole issue audience can read.
export function embeddedFiles(files:Attachment[]) {
  return new Set(files.filter(file=>!file.restricted).map(file=>file.name));
}

// Transferred files by the name the text uses. A name shared by two attached files is left unmapped.
export function knownReferences(raw:unknown,known:SourceAttachmentReference[]|undefined) {
  if (!known?.length) return;
  const files=new Set(issueItems(raw).attachments.filter(file=>!file.restricted).map(file=>file.id));
  const result=new Map<string,string>(),ambiguous=new Set<string>();
  for (const {file,reference,localId} of known) if (files.has(file)) {
    if (result.has(reference) && result.get(reference)!==localId) ambiguous.add(reference);
    result.set(reference,localId);
  }
  for (const reference of ambiguous) result.delete(reference);
  return result;
}

export function attachmentItem(file:RedmineAttachment,hidden:ReadonlySet<string>):Attachment {
  const restricted=hidden.has(file.id);
  return {kind:'attachment',id:file.id,name:file.filename,size:file.filesize,mediaType:file.content_type||'application/octet-stream',
    author:restricted?null:file.author??null,created:file.created_on,updated:file.created_on,...restricted&&{restricted:true,confirmedPrivate:true as const}};
}

export function issueItems(raw:unknown,context?:{projectKey:string;files?:ReadonlyMap<string,string>}) {
  const data=read(issueDetails,raw);
  const journals=redmineRecords(data.journals??[],row=>read(journalShape,row));
  const files=redmineRecords(data.attachments??[],row=>read(attachmentShape,row));
  const hidden=privateAttachmentIds(journals.items);
  const attachments=files.items.map(file=>attachmentItem(file,hidden));
  const embedding=context && {projectKey:context.projectKey,files:embeddedFiles(attachments),...context.files && {attachments:context.files}};
  return {
    comments:journals.items.filter(commentNotes).map(journal=>commentItem(journal,embedding)),
    attachments,
    journals:journals.items,
    problems:{comment:journals.problems,attachment:files.problems},
  };
}

export async function attachmentInventory(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity) {
  const {attachments,problems}=issueItems(await requireVisibleIssue(transport,project,issue,'journals,attachments'));
  return {files:new Map(attachments.map(file=>[file.id,file])),problems:problems.attachment};
}

// Journals and attachments arrive in one issue response, so a single page also confirms absence.
async function issuePage(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'attachment',cursor:string|null,
  context?:SourceRenderContext):Promise<SourcePage<SourceItem>> {
  if (cursor!==null) throw new SourceFailure('invalid-cursor');
  const raw=await requireVisibleIssue(transport,project,issue,'journals,attachments');
  const rendering={projectKey:context?.projectKey??project.key};
  let items=issueItems(raw,rendering);
  const waiting=kind==='comment' && items.comments.some(item=>item.kind==='comment' && item.body.warnings.includes('unmapped-attachment'));
  if (waiting && context?.attachmentReferences) {
    const files=knownReferences(raw,(await context.attachmentReferences([issue.id])).get(issue.id));
    if (files?.size) items=issueItems(raw,{...rendering,files});
  }
  return {items:kind==='comment'?items.comments:items.attachments,next:null,problems:items.problems[kind]};
}

function offset(cursor:string|null) {
  if (cursor===null) return 0;
  if (!/^\d{1,9}$/u.test(cursor)) throw new SourceFailure('invalid-cursor');
  return Number(cursor);
}

// https://www.redmine.org/projects/redmine/wiki/Rest_TimeEntries: the issue filter also returns
// entries of its subtasks, so the page keeps only rows that belong to the issue itself.
async function worklogPage(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,cursor:string|null):Promise<SourcePage<SourceItem>> {
  const id=issueId(issue),start=offset(cursor);
  const params=new URLSearchParams({issue_id:id,offset:String(start),limit:String(pageSize)});
  const data=read(timeEntries,await transport.json('/time_entries.json?'+params,cursor!==null));
  if (data.offset!==undefined && data.offset!==start) throw invalid();
  await requireVisibleIssue(transport,project,issue);
  const parsed=redmineRecords(data.time_entries,raw=>read(timeEntry,raw));
  const items=parsed.items.filter(entry=>entry.issue?.id===id).map((entry):SourceItem=>({kind:'worklog',id:entry.id,author:entry.user??null,
    created:entry.created_on,updated:entry.updated_on,started:entry.spent_on+'T00:00:00.000Z',seconds:Math.max(1,Math.round(entry.hours*3600)),
    restricted:false,body:typedWorklog(entry.activity?.name,redmineText(entry.comments))}));
  const received=data.time_entries.length;
  if (received===0 && start<data.total_count) throw new SourceFailure('retry');
  return {items,problems:parsed.problems,next:start+received<data.total_count?String(start+received):null};
}

// 1.3.0 transferred spent time without its activity.
export const redmineRevisedDetails:readonly SourceItem['kind'][]=['worklog'];

export function redmineDetails(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],cursor:string|null,
  context?:SourceRenderContext) {
  return kind==='worklog'?worklogPage(transport,project,issue,cursor):issuePage(transport,project,issue,kind,cursor,context);
}

export async function redmineHiddenDetails(transport:RedmineTransport,project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]) {
  const hidden=new Set<string>();
  if (kind==='comment') {
    const {journals}=issueItems(await requireVisibleIssue(transport,project,issue,'journals'));
    const visible=new Set(journals.filter(j=>!j.private_notes && commentNotes(j)).map(j=>j.id));
    for (const id of ids) if (!visible.has(id)) hidden.add(id);
    return hidden;
  }
  const id=issueId(issue);
  for (const entry of ids) {
    if (!/^[1-9]\d{0,9}$/u.test(entry)) throw invalid();
    const raw=await transport.optional('/time_entries/'+entry+'.json');
    const row=raw===undefined?undefined:z.object({time_entry:z.object({id:redmineId,issue:z.object({id:redmineId}).optional()})}).safeParse(raw);
    if (!row?.success || row.data.time_entry.id!==entry || row.data.time_entry.issue?.id!==id) hidden.add(entry);
  }
  if (hidden.size) await requireVisibleIssue(transport,project,issue);
  return hidden;
}
