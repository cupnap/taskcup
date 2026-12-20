import type {DocBlock,RichDocument} from '@taskcup/shared';
import type {SourceDefinitions} from './project-environment-definitions';
import type {EnvironmentCapability,SourceEnvironment,SourceHistory,SourceIssueEnvironment} from './project-environment';
import type {Readable} from 'node:stream';

export type RecordProblem={id:string;reason:string;warnings?:string[];values?:string[]};
// An address the source attaches to an issue: it has no file to copy and becomes a web link. Reports show the id, so it
// cannot be the address itself.
export type SourceWebLink={id:string;title:string;url:string;summary?:string};
// What the links of an issue lose in Taskcup: links without a page to open, and the delay of a schedule dependency.
export type SourceLinkProblem={reason:'web-link'|'link-delay';warnings:string[]};
export type SourcePage<T>={items:T[];next:string|null;problems?:RecordProblem[];links?:SourceWebLink[];attachmentBatch?:SourceAttachmentBatch;
  // Where to continue, in smaller steps, when the source refuses the files of this page.
  resume?:string};
export type SourceCheckpoint={page:string|null;watermark:string|null};
export type SourceProject={id:string;key:string;name:string;confirmedUnrestricted?:boolean;columns?:Record<string,string>|null};
export type SourceValue={id:string;name:string};
export type SourcePerson=SourceValue & {email?:string;active:boolean};
// Plain: the source keeps the words alone, so no file or picture of a Taskcup description reaches it.
export type SourceText={text:string;document?:RichDocument;warnings:string[];pairText?:string;plain?:true};
export type SourceIssueIdentity={id:string;key:string};
// The description as the source stores it. `verbatim` markup has no reader here, `plain` text has nothing to lose, and
// `document` is the Taskcup copy of this text alone when the source shows more around it.
export type SourceMarkup={markup:'markdown'|'html'|'asana'|'textile'|'markdown-or-textile'|'verbatim'|'plain';text:string;document?:RichDocument;
  // The full address a link of the text opens in the source. The same one is compared in both texts.
  address?:(href:string)=>string};
// What merging a Taskcup edit needs besides the issue: the revision lets the source refuse a write over a newer state.
export type SourceMergeState={source:SourceMarkup;revision?:string};
// An outside parent belongs to another project of the source: a web link to it replaces the hierarchy.
export type SourceParent=SourceIssueIdentity & {outside?:true;title?:string;url?:string};
// A sequential issue has no source number: Taskcup numbers it in arrival order, and its parent is in the same project.
export type SourceIssue=SourceIssueIdentity & ({
  availability:'available';numbering?:'sequential';environment?:SourceIssueEnvironment;participants?:SourcePerson[];previewItems?:Partial<Record<SourceItem['kind'],SourceItem[]>>;title:string;description:SourceText;created:string;updated:string;
  author:SourcePerson|null;creator?:SourcePerson|null;assignee:SourcePerson|null;type:SourceValue;status:SourceValue;priority:SourceValue|null;
  parent:SourceParent|null;labels:string[];dueDate?:string|null;comments:number;attachments:number;worklogs:number;
  links:{type:SourceValue;inward:boolean;other:SourceIssueIdentity}[];
  // Fields the source keeps private: the issue carries a neutral value, none for a date or a label, and the report names the field, never the value.
  privateValues?:('status'|'type'|'priority'|'dueDate'|'labels')[];
  // Fields the answer left out or gave in a form that cannot be read: the issue keeps what it had, and the report names them.
  unread?:('status'|'priority'|'assignee'|'labels'|'description'|'dueDate')[];
  // Where the source keeps a field that has no place of its own there, such as a column of a board. A value read from one
  // place says nothing about another.
  places?:Partial<Record<WritableField,string>>;
  // Columns selected automatically before explicit mappings were available.
  automatic?:Partial<Record<WritableField,string>>;
  // Fields whose source answer ends at a limit without a further page: the issue carries the values the source listed.
  incompleteFields?:string[];
  // Present only when the context asks for it, so it never takes part in comparing issues.
  merge?:SourceMergeState;
  // The direct parent is itself a subtask, see nestedUnder.
  nested?:true;
  // The chain of parents leads back to the issue, see outsideLoop.
  parentLoop?:true;
  // The type of a subtask whose parent turns out to be in another project, where the source does not mark such parents.
  topLevelType?:SourceValue;
  // Labels Taskcup cannot store, set by sourceLabels. The report names them.
  lostLabels?:string[];
  linkProblems?:SourceLinkProblem[];
} | {availability:'restricted'|'unavailable';securityUnknown?:true});
// Positive, issue-scoped evidence from the source's current public documents.
export type SourceFileAudience={publicCommentIds?:string[];issueBody?:true};
export type SourceItem={id:string;author:SourcePerson|null;created:string;updated:string} & (
  {kind:'comment';body:SourceText;restricted:boolean} |
  // A hidden note exists but the credential may not read it: the stored one stays.
  {kind:'worklog';seconds:number;started:string;body:SourceText;restricted:boolean;noteHidden?:true} |
  ({kind:'attachment';name:string;size:number;mediaType:string;restricted?:boolean;confirmedPrivate?:true} & SourceFileAudience)
);
export type SourceHistoryPage=SourcePage<SourceHistory> & {restrictedIssues?:string[];unconfirmedIssues?:string[];visibleFields?:Record<string,string[]>};
// snapshotDue: the delta could not see every change (such as records that left the project), so the pass
// reads a full snapshot as soon as the delta ends.
export type SourceIssuePage=SourcePage<SourceIssue> & {watermark:string|null;snapshotDue?:true;definitions?:SourceDefinitions};
export type SourceAttachmentReference={file:string;reference:string;localId:string};
// listOnly: the source leaves out what a list does not bring, as a preview short of requests does. Asked only when there
// is something to leave out.
export type SourceRenderContext={environment?:SourceEnvironment;people?:ReadonlyMap<string,string>;attachments?:ReadonlyMap<string,string>;projectKey:string;
  targetKey?:string;cardPath?:string;knownFiles?:ReadonlySet<string>;approvedFiles?:ReadonlySet<string>;previewDetails?:boolean;listOnly?:()=>boolean;merging?:true;
  // The previous attempt to go on from the same place failed. A source then leaves out what it cannot read of the first record.
  repeated?:boolean;
  ownedFileReferences?:ReadonlyMap<string,string|null>;heldFiles?:ReadonlySet<string>;
  attachmentReferences?:(issueIds:string[])=>Promise<Map<string,SourceAttachmentReference[]>>};
// Fields a source can accept from Taskcup.
export type WritableField='title'|'description'|'dueDate';
// A file of the issue that came from the source: its id there, the reference its text embeds it by, if any, and its name.
export type SourceFile={remoteId:string;reference:string|null;name:string;mediaType:string};
// The Taskcup document of a description, keyed files by local attachment id. Providers render it only through
// writeback-text, which gives embedded files their source addresses and refuses the ones the source does not hold.
// `written` gives blocks the source renders around its own text the same replacement of Taskcup addresses the document had.
export type SourceDescription={document:RichDocument;files:ReadonlyMap<string,SourceFile>;written?:(blocks:readonly DocBlock[])=>DocBlock[]};
export type SourcePatch={title?:string;description?:SourceDescription;dueDate?:string|null};
// What the source holds right after a write: the text its answer shows, or the one `sent` where the answer shows none.
export type SourceWritten={text:string;sent?:true};
export type SourceReceipt={revision?:string;title?:SourceWritten;description?:SourceWritten};
export type SourceAttachmentBatch={
  read(id:string,maxBytes:number,onReference?:(reference:string)=>void):Promise<Readable>;
  verify(reject?:(id:string,error:SourceFailure)=>void,attest?:(id:string,audience:SourceFileAudience)=>void):Promise<void>;
};
export type DailyCalls={account:string|null;limit:number;degraded?:boolean};
// The cause of a 'retry' that ends when the source counts the calls of the next day.
export const dailyLimit='daily-limit';
// An inventory may need more requests than the source answers at once: it goes on from the last page saved. A source that can
// read again in this attempt all that may have changed says so: the saved pages are then dropped or no longer need checking.
// Age: the milliseconds since the page was read. Restart keeps the first pages, none unless told how many.
export type InventoryPage={ids:string[];next:string;age?:number};
export type InventoryProgress={read():Promise<readonly InventoryPage[]>;save(ids:string[],next:string|null,watermark:string|null):Promise<void>;
  restart(keep?:number):Promise<void>;renewed():void};
export interface ProjectSource {
  readonly resourceId?:string;
  // 'pairs' writes through peer pair synchronization; 'source' writes through writeBack below.
  capabilities:{changes:'cursor'|'rescan';webhooks:boolean;writeBack:false|'pairs'|'source';writableFields?:readonly WritableField[];
    issueParticipants?:boolean;environment?:readonly EnvironmentCapability[];
    // Issues bring the definitions of everything they use, so they can be read with a catalogue from before.
    issueDefinitions?:boolean;
    // Every thread of comments takes a request, so the comments of quiet issues are compared slowly.
    costlyComments?:boolean};
  // A source that limits the calls of an account per day: the calls of this connection so far, and the limit.
  dailyCalls?:{sent():number;limit():Promise<DailyCalls>};
  // A source with a low limit on requests gives a preview a share of them and tells how many are left. Over it a request fails
  // with 'retry'.
  limitPreview?():()=>number;
  requiresAccessConfirmation?(project:SourceProject):Promise<boolean>;
  // The source does not tell which records or fields of the project are closed: everything its credential reads is transferred.
  accessUnmarked?(project:SourceProject):Promise<boolean>;
  environment?(project:SourceProject):Promise<SourceEnvironment>;
  // Independent catalogue edits can arrive even when the issue delta is empty.
  refreshEnvironmentOnEmptyDelta?(project:SourceProject,current:SourceEnvironment):Promise<SourceEnvironment|undefined>;
  history?(project:SourceProject,issues:SourceIssueIdentity[],page:string|null,environment:SourceEnvironment):Promise<SourceHistoryPage>;
  projects(page:string|null):Promise<SourcePage<SourceProject>>;
  // The provider captures the lower bound for catch-up on the source's clock at snapshot start.
  // Cursors include the frozen window and page token. A subsequent window overlaps the previous one.
  issues(project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext):Promise<SourceIssuePage>;
  cutoverIssueIds?(project:SourceProject,progress?:InventoryProgress):Promise<Set<string>>;
  // Fetch current records for up to 100 stable IDs, with the same visibility checks as a snapshot.
  readIssues?(project:SourceProject,issues:SourceIssueIdentity[],context:SourceRenderContext):Promise<SourceIssue[]|undefined>;
  readIssue?(project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext):Promise<SourceIssue>;
  changes(project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext):Promise<SourceIssuePage>;
  details(project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null,
    context:SourceRenderContext):Promise<SourcePage<SourceItem>>;
  // The result contains only requested comment IDs that remain visible to the entire issue audience.
  publicComments?(ids:string[]):Promise<Set<string>>;
  hiddenDetailIds?(project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]):Promise<Set<string>>;
  // The files an issue shows, read so far in steps. Once the list is done, a file missing from it may have left the issue.
  shownFiles?(project:SourceProject,issue:SourceIssueIdentity,page:string|null):Promise<{ids:string[];page:string;done:boolean}>;
  // A fresh look at the description and the comments that showed each file, right before Taskcup removes it: whether it is gone from
  // there. A file the source had no answer for is missing from the result.
  goneFiles?(project:SourceProject,issue:SourceIssueIdentity,page:string,files:{id:string;comments:string[]}[]):Promise<Map<string,boolean>>;
  people(project:SourceProject,page:string|null):Promise<SourcePage<SourcePerson>>;
  attachment(project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,onReference?:(reference:string)=>void,context?:SourceRenderContext):Promise<Readable>;
  beginAttachments?(project:SourceProject,issue:SourceIssueIdentity,context?:SourceRenderContext):Promise<SourceAttachmentBatch>;
  // Rejects with 'write-denied' when the credential can read the project but cannot change its records.
  checkWriteAccess?(project:SourceProject):Promise<void>;
  // The revision is the one the merge has read, as SourceMergeState gives it: a source that tests it on a write answers
  // 'retry' when the issue has changed since, and names the revision it has written.
  // The receipt tells the write apart from what people change in the source before the issue is read again.
  writeBack?(project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch,revision?:string):Promise<SourceReceipt|void>;
}
export class SourceFailure extends Error {
  // The detail names why a source refused a write, such as 'description:unmapped-file' or 'http-422'.
  // Of an unavailable source it tells which part is: 'project' when the project itself is out of reach.
  constructor(readonly reason:'authorization'|'retry'|'invalid-cursor'|'unavailable'|'invalid-response'|'restricted-attachment'|'incomplete-search'|'write-denied',
    readonly retryAfterMs?:number,readonly detail?:string) {
    super(reason);
  }
}

// A refusal of the very request that finds the project means that the account does not see the project.
export async function findingProject<T>(find:()=>Promise<T>) {
  try {return await find();}
  catch (error) {
    if (error instanceof SourceFailure && error.reason==='unavailable' && error.detail===undefined) throw new SourceFailure('unavailable',undefined,'project');
    throw error;
  }
}
