import {z} from 'zod';
import {idSchema} from '../../common';
import {projectKeySchema} from '../projects/schemas';
import {dateTimeCheck} from '../../validation';
import {taskcupRecord} from '../../validation-record';

const sourceId=z.string().min(1).max(255).regex(/^[^\0\p{Cc}]+$/u);
const value=z.object({id:sourceId,name:z.string()});
const project=value.extend({key:z.string()});
const count=z.number().int().nonnegative();
const problem=z.object({reason:z.string(),count});
const options=<T extends z.ZodType>(item:T)=>z.object({
  statuses:z.array(item),types:z.array(item),priorities:z.array(item),people:z.array(item),
});
const map=taskcupRecord(sourceId,z.string().min(1).max(255)).refine(v=>Object.keys(v).length<=10000);
// `externalPeople`: people with a matching account whom the user leaves external. Others are matched by address during the transfer.
export const projectSyncMapping=z.object({statuses:map,types:map,priorities:map,people:map,fields:map.optional(),
  columns:map.optional(),externalPeople:z.array(sourceId).max(10000).optional()}).strict();
export const projectSyncSelection=z.object({remoteProject:sourceId}).strict();
export const projectSyncPreviewRequest=projectSyncSelection.extend({columns:map.optional()});
export const projectSyncStart=projectSyncSelection.extend({mapping:projectSyncMapping,confirmUnrestricted:z.literal(true).optional(),
  targetKey:projectKeySchema.optional(),snapshotTotal:count.max(2147483647).optional()});
export const projectSyncRemap=projectSyncStart.omit({confirmUnrestricted:true,targetKey:true,snapshotTotal:true}).extend({revision:z.string().regex(/^[0-9a-f]{64}$/)});
export const projectSyncControl=projectSyncSelection.extend({
  operation:z.enum(['pause','resume','disconnect','force-disconnect','enable-writeback','disable-writeback']),
});
export const projectSyncQuery=z.object({cursor:z.string().max(16384).optional()}).strict();
export const projectSyncProjects=z.object({items:z.array(project),next:z.string().nullable()});
// `partial`: the source limits requests and only a part was read. With 'details' all issues are counted, but not all their
// comments, time and files.
export const projectSyncPreview=z.object({project,partial:z.enum(['issues','details']).optional(),counts:z.object({issues:count,comments:count,attachments:count,worklogs:count,people:count,fields:count.optional(),versions:count.optional(),components:count.optional(),sprints:count.optional(),history:count.optional()}),
  fields:z.array(value.extend({kind:z.string(),used:count,action:z.enum(['create','map','text','skip','service']),
    reason:z.enum(['permission','unsupported','restricted']).optional(),suggested:z.string().nullable(),compatible:z.array(z.string())})).optional(),
  fieldTargets:z.array(value).optional(),
  columns:z.array(z.object({id:sourceId,role:z.enum(['status','priority','assignee','dueDate']),subitem:z.boolean(),selected:sourceId.nullable(),
    automatic:sourceId.nullable(),missing:z.boolean().optional(),options:z.array(value)})).optional(),
  reconnect:z.boolean().optional(),mappingRevision:z.string().optional(),createClassifications:z.boolean().optional(),
  accessConfirmationRequired:z.boolean().optional(),accessUnmarked:z.boolean().optional(),problems:z.array(problem),keyOccupied:z.boolean(),options:options(value.extend({suggested:z.string().nullable(),requiresMapping:z.boolean().optional()})),targets:options(value)});
const passState={
  state:z.enum(['running','paused','disconnected','authorization','failed']),phase:z.enum(['snapshot','changes']),
};
export const projectSyncPasses=projectSyncProjects.extend({items:z.array(project.extend({
  ...passState,scanned:count,snapshotTotal:count.nullable(),
}))});
export type ProjectSyncPasses=z.infer<typeof projectSyncPasses>;
export const projectSyncStatus=z.object({pass:z.object({
  ...passState,
  direction:z.enum(['inbound','both']),processed:count,recoveryRemaining:count.optional(),sourceRetryAt:z.iso.datetime().optional(),projectId:idSchema,problems:z.array(problem),
  // How often a source with a daily limit of calls is read, and until when an exhausted limit holds the transfer.
  refresh:z.object({everySeconds:count.optional(),pausedUntil:z.string().check(dateTimeCheck).optional()}).optional(),
}).nullable()});
export type ProjectSyncPreview=z.infer<typeof projectSyncPreview>;
export type ProjectSyncStatus=z.infer<typeof projectSyncStatus>;
export type ProjectSyncMapping=z.infer<typeof projectSyncMapping>;

export const projectSyncReportQuery=projectSyncSelection.extend(projectSyncQuery.shape);
export const projectSyncPending=z.object({relations:count,files:count,details:count,history:count});
export type ProjectSyncPending=z.infer<typeof projectSyncPending>;
const projectSyncReportItem=z.object({reason:z.string(),kind:z.string(),sourceId:z.string(),issueKey:z.string().nullable(),
  issueUrl:z.string().nullable(),size:count.nullable(),pending:projectSyncPending.optional(),warnings:z.array(z.string()).optional(),
  sourceValues:z.object({title:z.string(),description:z.string(),dueDate:z.string().nullable()}).partial().optional(),
  values:z.array(z.string()).optional()});
export const projectSyncReport=z.object({items:z.array(projectSyncReportItem),next:z.string().nullable()});
export type ProjectSyncReportPage=z.infer<typeof projectSyncReport>;
