import type {DocBlock,RichDocument} from '@taskcup/shared';
import type {EnvironmentCapability,SourceEnvironment,SourceHistory,SourceIssueEnvironment} from './project-environment';
import type {Readable} from 'node:stream';

export type RecordProblem={id:string;reason:string;warnings?:string[]};
export type SourcePage<T>={items:T[];next:string|null;problems?:RecordProblem[];attachmentBatch?:SourceAttachmentBatch};
export type SourceCheckpoint={page:string|null;watermark:string|null};
export type SourceProject={id:string;key:string;name:string;confirmedUnrestricted?:boolean};
export type SourceValue={id:string;name:string};
export type SourcePerson=SourceValue & {email?:string;active:boolean};
export type SourceText={text:string;document?:RichDocument;warnings:string[];pairText?:string};
export type SourceIssueIdentity={id:string;key:string};
// A sequential issue has no source number: Taskcup numbers it in arrival order, and its parent is in the same project.
export type SourceIssue=SourceIssueIdentity & ({
  availability:'available';numbering?:'sequential';environment?:SourceIssueEnvironment;participants?:SourcePerson[];previewItems?:Partial<Record<SourceItem['kind'],SourceItem[]>>;title:string;description:SourceText;created:string;updated:string;
  author:SourcePerson|null;creator?:SourcePerson|null;assignee:SourcePerson|null;type:SourceValue;status:SourceValue;priority:SourceValue|null;
  parent:SourceIssueIdentity|null;labels:string[];dueDate?:string|null;comments:number;attachments:number;worklogs:number;
  links:{type:SourceValue;inward:boolean;other:SourceIssueIdentity}[];
  // Fields the source keeps private: the issue carries a neutral value, none for a date, and the report names the field, never the value.
  privateValues?:('status'|'type'|'priority'|'dueDate')[];
} | {availability:'restricted'|'unavailable';securityUnknown?:true});
// Positive, issue-scoped evidence from the source's current public documents.
export type SourceFileAudience={publicCommentIds?:string[];issueBody?:true};
export type SourceItem={id:string;author:SourcePerson|null;created:string;updated:string} & (
  {kind:'comment';body:SourceText;restricted:boolean} |
  {kind:'worklog';seconds:number;started:string;body:SourceText;restricted:boolean} |
  ({kind:'attachment';name:string;size:number;mediaType:string;restricted?:boolean;confirmedPrivate?:true} & SourceFileAudience)
);
export type SourceHistoryPage=SourcePage<SourceHistory> & {restrictedIssues?:string[];unconfirmedIssues?:string[];visibleFields?:Record<string,string[]>};
// snapshotDue: the delta could not see every change (such as records that left the project), so the pass
// reads a full snapshot as soon as the delta ends.
export type SourceIssuePage=SourcePage<SourceIssue> & {watermark:string|null;snapshotDue?:true};
export type SourceAttachmentReference={file:string;reference:string;localId:string};
export type SourceRenderContext={environment?:SourceEnvironment;people?:ReadonlyMap<string,string>;attachments?:ReadonlyMap<string,string>;projectKey:string;
  targetKey?:string;cardPath?:string;knownFiles?:ReadonlySet<string>;approvedFiles?:ReadonlySet<string>;previewDetails?:boolean;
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
export type SourceAttachmentBatch={
  read(id:string,maxBytes:number,onReference?:(reference:string)=>void):Promise<Readable>;
  verify(reject?:(id:string,error:SourceFailure)=>void,attest?:(id:string,audience:SourceFileAudience)=>void):Promise<void>;
};
export interface ProjectSource {
  readonly resourceId?:string;
  // 'pairs' writes through peer pair synchronization; 'source' writes through writeBack below.
  capabilities:{changes:'cursor'|'rescan';webhooks:boolean;writeBack:false|'pairs'|'source';writableFields?:readonly WritableField[];
    issueParticipants?:boolean;environment?:readonly EnvironmentCapability[]};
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
  cutoverIssueIds?(project:SourceProject):Promise<Set<string>>;
  // Fetch current records for up to 100 stable IDs, with the same visibility checks as a snapshot.
  readIssues?(project:SourceProject,issues:SourceIssueIdentity[],context:SourceRenderContext):Promise<SourceIssue[]|undefined>;
  readIssue?(project:SourceProject,issue:SourceIssueIdentity,context:SourceRenderContext):Promise<SourceIssue>;
  changes(project:SourceProject,cursor:SourceCheckpoint,context:SourceRenderContext):Promise<SourceIssuePage>;
  details(project:SourceProject,issue:SourceIssueIdentity,kind:SourceItem['kind'],page:string|null,
    context:SourceRenderContext):Promise<SourcePage<SourceItem>>;
  // The result contains only requested comment IDs that remain visible to the entire issue audience.
  publicComments?(ids:string[]):Promise<Set<string>>;
  hiddenDetailIds?(project:SourceProject,issue:SourceIssueIdentity,kind:'comment'|'worklog',ids:string[]):Promise<Set<string>>;
  people(project:SourceProject,page:string|null):Promise<SourcePage<SourcePerson>>;
  attachment(project:SourceProject,issue:SourceIssueIdentity,id:string,maxBytes:number,onReference?:(reference:string)=>void,context?:SourceRenderContext):Promise<Readable>;
  beginAttachments?(project:SourceProject,issue:SourceIssueIdentity,context?:SourceRenderContext):Promise<SourceAttachmentBatch>;
  // Rejects with 'write-denied' when the credential can read the project but cannot change its records.
  checkWriteAccess?(project:SourceProject):Promise<void>;
  writeBack?(project:SourceProject,issue:SourceIssueIdentity,patch:SourcePatch):Promise<void>;
}
export class SourceFailure extends Error {
  // The detail names why a source refused a write, such as 'description:unmapped-file' or 'http-422'.
  constructor(readonly reason:'authorization'|'retry'|'invalid-cursor'|'unavailable'|'invalid-response'|'restricted-attachment'|'incomplete-search'|'write-denied',
    readonly retryAfterMs?:number,readonly detail?:string) {
    super(reason);
  }
}
