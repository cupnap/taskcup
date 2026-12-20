import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import { idSchema, nameSchema } from '../../common';
import { customFieldKindSchema, customFieldOptionSchema } from '../customfields/schemas';
import { createIssueSchema, issueDescriptionSchema } from '../issue/schemas';
import { createProjectSchema } from '../projects/schemas';
import { workflowSchemeSchema } from '../workflow/schemas';
import { permissionPrincipalSchema } from '../permissions/schemas';

export const siteProjectTransferModeSchema = z.enum(['project','configuration']);
export const siteProjectArchiveBytes = 16*1024*1024;
export const siteProjectArchiveQuerySchema = z.object({
  mode:siteProjectTransferModeSchema,
  stream:z.enum(['true','false']).optional().describe(
    'Project exports default to a full JSON Lines archive. Use false for legacy JSON containing only issue fields. Configuration exports default to JSON.',
  ),
}).strict();
const number = taskcupNumber().int().min(1).max(2147483647);
const localId = taskcupPipeline(idSchema.transform(value=>value.toLowerCase()));
const reference = z.object({id:localId,name:nameSchema}).strict();
const byHierarchy = reference.extend({level:taskcupNumber().int().min(-1).max(31)});
const source = createProjectSchema.pick({key:true,name:true});

export const siteProjectArchiveIssueSchema = createIssueSchema.pick({title:true}).extend({
  number,
  description:issueDescriptionSchema,
  typeId:localId,
  statusId:localId,
  priorityId:localId,
  parentNumber:number.nullable(),
  securityLevelId:localId.nullable().optional(),
  labels:createIssueSchema.shape.labels.unwrap(),
  dueDate:createIssueSchema.shape.dueDate.unwrap(),
}).strict();

const projectArchiveMetadata = z.object({
  format:z.literal('taskcup-project'),
  version:z.literal(1),
  mode:siteProjectTransferModeSchema,
  source,
  workflow:workflowSchemeSchema,
  types:z.array(byHierarchy).max(1000),
  priorities:z.array(reference).max(1000),
  screens:z.array(reference).max(1000),
  fields:z.array(reference.extend({kind:z.string().min(1).max(40)})).max(1000),
  resolutions:z.array(reference).max(1000),
  // Fields that the source of the project closed and rules of the workflow name. The archive has no values of them.
  closedFields:z.array(reference.extend({
    kind:customFieldKindSchema.exclude(['readonly','hidden-switch']),options:z.array(customFieldOptionSchema).max(1000),
  })).max(1000).optional(),
  securityLevels:z.array(reference.extend({principals:z.array(permissionPrincipalSchema).max(200)})).max(1000).optional(),
}).strict();

export const siteProjectArchiveSchema = projectArchiveMetadata.extend({
  issues:z.array(siteProjectArchiveIssueSchema).max(200000),
}).superRefine((archive,context)=>{
  if (archive.mode==='configuration' && archive.issues.length) context.addIssue({
    code:'custom',path:['issues'],message:'A configuration archive contains no issues',
  });
  const numbers = new Set<number>();
  for (const item of archive.issues) {
    if (numbers.has(item.number)) {
      context.addIssue({code:'custom',path:['issues'],message:'Issue numbers must be unique'});
      break;
    }
    numbers.add(item.number);
  }
  for (const kind of ['types','priorities','screens','fields','resolutions','closedFields'] as const) {
    const references = archive[kind] ?? [];
    if (new Set(references.map(item=>item.id)).size!==references.length)
      context.addIssue({code:'custom',path:[kind],message:'Reference identifiers must be unique'});
  }
});

export const siteProjectConfigurationStateSchema = z.object({revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export const siteProjectConfigurationStatusSchema = siteProjectConfigurationStateSchema.extend({closedFields:z.array(z.string()).optional()});
export const siteProjectImportControlSchema = z.object({}).strict();
export const siteProjectImportInputSchema = siteProjectConfigurationStateSchema.extend({archive:siteProjectArchiveSchema});
export const siteProjectUserMappingSchema = z.discriminatedUnion('choice',[
  z.object({sourceId:localId,choice:z.literal('existing'),userId:localId}).strict(),
  z.object({sourceId:localId,choice:z.enum(['inactive','former'])}).strict(),
]);
export const siteProjectImportPreviewSchema = siteProjectConfigurationStateSchema.extend({
  mode:siteProjectTransferModeSchema,
  issueCount:taskcupNumber().int().nonnegative(),
  conflicts:z.array(z.object({
    code:z.enum(['TARGET_STALE','TARGET_NOT_EMPTY','TARGET_DRAFT','TARGET_SHARED_WORKFLOW','IMPORT_RUNNING',
      'TYPE_REFERENCE','PRIORITY_REFERENCE','SCREEN_REFERENCE','FIELD_REFERENCE','RESOLUTION_REFERENCE',
      'ISSUE_REFERENCE','WORKFLOW_REFERENCE','FIELD_CONTEXT_REFERENCE','FIELD_CLOSED']),
    reference:z.string().nullable(),
  }).strict()),
  people:z.array(z.object({sourceId:localId,name:nameSchema,suggestedUserId:localId.nullable()}).strict()).optional(),
  omissions:z.array(z.object({code:z.string(),reference:z.string().nullable(),count:taskcupNumber().int().positive()}).strict()).optional(),
});
export const siteProjectImportJobSchema = z.object({
  id:localId,
  source,
  state:z.enum(['queued','running','completed','failed']),
  processed:taskcupNumber().int().nonnegative(),
  total:taskcupNumber().int().nonnegative(),
  errorCode:z.string().nullable(),
}).strict();

export const siteProjectStreamHeaderSchema = projectArchiveMetadata.extend({version:z.literal(2)});
export const siteProjectStreamRecordSchema = z.object({
  kind:z.enum(['issue','securityLevel','comment','attachment','attachmentChunk','worklog','estimate','fieldDefinition','fieldValue',
    'link','component','componentLink','version','versionLink','sprint','history','permissionScheme','notificationScheme','principal',
    'user','resolution','watcher','vote','projectReference','fieldContext']),
  data:taskcupRecord(z.string(),z.unknown()),
}).strict();
export const siteProjectStreamEndSchema = z.object({end:z.literal(true),records:taskcupNumber().int().nonnegative().max(2147483647)}).strict();
export const siteProjectStreamErrorSchema = z.object({error:z.object({
  code:z.enum(['SITE_PROJECT_EXPORT_CHANGED','SITE_PROJECT_EXPORT_INTERRUPTED']),message:z.string(),
}).strict()}).strict();
export const siteProjectStreamImportSchema = siteProjectStreamEndSchema.extend({
  userMappings:z.array(siteProjectUserMappingSchema).max(2000).optional(),
}).superRefine(({userMappings},ctx)=>{
  if (userMappings && new Set(userMappings.map(({sourceId})=>sourceId)).size!==userMappings.length)
    ctx.addIssue({code:'custom',path:['userMappings'],message:'Choose one mapping per source user'});
});
export const siteProjectUploadInputSchema = siteProjectConfigurationStateSchema.extend({header:siteProjectStreamHeaderSchema});
export const siteProjectUploadBatchSchema = z.object({
  offset:siteProjectStreamEndSchema.shape.records,
  records:z.array(siteProjectStreamRecordSchema).min(1).max(200),
}).strict();
export const siteProjectUploadSchema = z.object({id:localId,records:siteProjectStreamEndSchema.shape.records}).strict();

export type SiteProjectArchive = z.infer<typeof siteProjectArchiveSchema>;
export type SiteProjectArchiveIssue = z.infer<typeof siteProjectArchiveIssueSchema>;
export type SiteProjectImportInput = z.infer<typeof siteProjectImportInputSchema>;
export type SiteProjectImportPreview = z.infer<typeof siteProjectImportPreviewSchema>;
export type SiteProjectImportJob = z.infer<typeof siteProjectImportJobSchema>;
export type SiteProjectStreamHeader = z.infer<typeof siteProjectStreamHeaderSchema>;
export type SiteProjectStreamRecord = z.infer<typeof siteProjectStreamRecordSchema>;
export type SiteProjectUserMapping = z.infer<typeof siteProjectUserMappingSchema>;
