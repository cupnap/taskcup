import {taskcupPipeline, taskcupUnion,taskcupRecord,taskcupNumber,urlCheck,idSchema,issueDescriptionSchema,issueKeySchema,worklogSchema} from '@taskcup/shared';
import {z} from 'zod';
import type {PeerAuthor} from './attribution';
import {moderationReceipt} from './comment-moderation';
import {peerTimestamp} from './field-versions';
import {itemVersionsSchema,type ItemVersions} from './item-versions';
import {mappedValuesSchema,type MappedValues} from './mapped-fields';

export const id=z.string().max(100).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
const date=z.string().max(48).refine(value=>Number.isFinite(Date.parse(value)));
const statusName=z.string().trim().min(1).max(255).regex(/^[^\0\p{Cc}\p{Cs}]*$/u);
const dueDate=taskcupPipeline(z.string().date().nullable().optional().transform(value=>value??null));
const title=z.string().trim().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u);
const labels=z.array(z.string().min(1).max(64).regex(/^[^\0\p{Cs}]*$/u)).max(30).default([]);
const jiraLabels=z.array(z.string().min(1).max(64).regex(/^[^\0\p{Cs}]*$/u)).max(31).default([]);
const attachmentId=taskcupUnion([id,taskcupPipeline(taskcupNumber().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String))]);
export const remoteAttachment=z.object({id:attachmentId,filename:z.string().min(1).max(255),
  size:taskcupNumber().int().nonnegative(),content:z.string().check(urlCheck).optional()});
export const taskcupAttachment=z.object({id:idSchema,name:z.string().min(1).max(255),size:taskcupNumber().int().nonnegative()});
export const taskcupPeerAttachmentSchema=taskcupAttachment.extend({source:idSchema.nullish()});
export const taskcupPeerWorklogSchema=worklogSchema.extend({source:idSchema.optional()});
export const jiraIssue=z.object({id,key:issueKeySchema,fields:z.object({
  summary:title,description:z.unknown().optional(),labels:jiraLabels,duedate:dueDate,priority:z.object({id}).nullish(),
  status:z.object({id,name:statusName.optional()}),updated:date,security:z.object({id}).nullish(),
  project:z.object({id,key:id.optional()}).nullish(),
}).passthrough()});
export const taskcupIssue=z.object({id:idSchema,key:issueKeySchema,title,description:issueDescriptionSchema,descriptionVersion:taskcupNumber().int(),
  labels,dueDate,priorityId:idSchema,statusId:idSchema,updatedAt:date,createdAt:date.optional(),
  archived:z.boolean().optional(),archivedAt:date.optional(),
  itemVersions:itemVersionsSchema.optional(),mapped:mappedValuesSchema.optional(),statusName:statusName.optional(),writeVersion:peerTimestamp.optional(),
  reporterName:statusName.optional(),projectId:idSchema.optional(),
});
export const jiraAttachments=z.object({id,fields:z.object({security:z.object({id}).nullish(),attachment:z.array(remoteAttachment).default([])})});
export const change=z.object({created:date,items:z.array(z.object({field:z.string().max(255),fieldId:z.string().max(255).nullish()}))});
export const changePage=z.object({startAt:taskcupNumber().int().nonnegative(),total:taskcupNumber().int().nonnegative(),values:z.array(change)});
export const dcChanges=z.object({changelog:z.object({histories:z.array(change)})});
const marketComment=z.object({
  id,body:z.unknown().optional(),created:date,updated:date,visibility:z.unknown().optional(),jsdPublic:z.boolean().optional(),author:z.unknown().optional(),
  properties:z.array(z.object({key:z.string(),value:z.unknown().optional()})).optional(),
});
export const taskcupComment=z.object({id:idSchema,body:issueDescriptionSchema,version:taskcupNumber().int(),createdAt:date,editedAt:date.nullable(),
  author:z.object({name:z.string()}).optional(),externalAuthor:z.object({name:z.string()}).optional(),internal:z.boolean().optional()});
export const taskcupPeerCommentSchema=taskcupComment.extend({source:idSchema.optional(),redactedAt:peerTimestamp.optional(),moderationReceipt:moderationReceipt.optional(),withheld:z.boolean().optional()});
export const jiraCommentPage=z.object({startAt:taskcupNumber().int().nonnegative(),total:taskcupNumber().int().nonnegative(),comments:z.array(marketComment)});
const jiraWorklog=z.object({
  id,author:z.unknown().optional(),visibility:z.unknown().optional(),comment:z.unknown().optional(),updated:date,started:date,
  timeSpentSeconds:taskcupNumber().int().positive().max(2147483647),
  properties:z.array(z.object({key:z.string(),value:z.unknown().optional()})).optional(),
});
export const jiraWorklogPage=z.object({startAt:taskcupNumber().int().nonnegative(),total:taskcupNumber().int().nonnegative(),worklogs:z.array(jiraWorklog)});
export const taskcupTransitions=z.array(z.object({id:idSchema}));
export const jiraTransitions=z.object({transitions:z.array(z.object({id,to:z.object({id})}))});
export const idObject=z.object({id});
export const idList=z.array(idObject).max(300);
export const jiraPerson=z.object({accountId:z.string().max(160).optional(),key:id.optional(),name:z.string().max(100).optional()});
export const issueIdentity=z.object({id,key:issueKeySchema});
export const jiraIssueLinks=z.object({id,fields:z.object({security:idObject.nullish(),issuelinks:z.array(z.object({
  id,type:idObject,inwardIssue:issueIdentity.optional(),outwardIssue:issueIdentity.optional(),
})).default([])})});
export const creationSearch=z.object({issues:z.array(issueIdentity).max(2)});
const jiraChangeItem=z.object({id,key:issueKeySchema,fields:z.object({updated:date})});
export const jiraChangePage=z.object({
  issues:z.array(jiraChangeItem).max(50),nextPageToken:z.string().max(4096).optional(),
  startAt:taskcupNumber().int().nonnegative().optional(),total:taskcupNumber().int().nonnegative().optional(),
});
const sourceMap=taskcupRecord(idSchema,idSchema).refine(value=>Object.keys(value).length<=10_000);
export const itemSourcesSchema=z.object({comments:sourceMap,worklogs:sourceMap});
export type FeedCursor={taskcup?:string|null;nextPageToken?:string;startAt?:number;window?:number;lastPoll?:number};
export type RemoteChange={id:string;key:string;updatedAt?:number};
export const timestamp=(date:string)=>Date.parse(date);

export type PeerFields={title:string;description:string;labels:string[];dueDate:string|null;priority?:string;status?:string;mapped?:MappedValues};
export type PeerPatch=Partial<PeerFields>;
export type RemoteProject={id:string;key?:string};
export type RemoteIssue={id:string;key:string;fields:PeerFields;updatedAt:number;createdAt?:number;observedAt:number;descriptionVersion?:number;project?:RemoteProject;
  itemVersions?:ItemVersions;restricted:boolean;statusName?:string;assignee?:PeerAuthor;reporterName?:string;writeVersion?:string};
export type PeerComment={id:string;body:string;timestamp:number;version?:number;marker?:unknown;restricted?:boolean;author?:PeerAuthor;
  source?:string;redactedAt?:string;moderationReceipt?:string;withheld?:boolean};
export type WorklogValues={seconds:number;startedAt:string;comment:string};
export type PeerWorklog=WorklogValues & {id:string;timestamp:number;marker?:unknown;restricted:boolean;author?:PeerAuthor;source?:string};
export type PeerAttachment={id:string;name:string;size:number;content?:string;source?:string};
export type PeerIssueLink={id:string;type:string;inward:boolean;other:{id:string;key:string}};

export class RemoteUnavailable extends Error {}
export class RemoteConflict extends Error {}
export class RemoteRejected extends Error {
  constructor(message:string,readonly status?:number) {super(message);}
}
export class RemoteCreatePending extends Error {}

export function parseRemote<S extends z.ZodTypeAny>(schema:S,value:unknown):z.output<S> {
  const result=schema.safeParse(value);
  if (!result.success) throw new RemoteRejected('Unsupported peer response');
  return result.data;
}

export const jiraFile=(value:z.infer<typeof remoteAttachment>):PeerAttachment=>
  ({id:value.id,name:value.filename,size:value.size,content:value.content});
