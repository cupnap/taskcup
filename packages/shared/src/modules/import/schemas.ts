import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber, taskcupCoercedNumber } from '../../validation-number';
import {z} from 'zod';
import {urlCheck} from '../../validation';
import {idSchema, nameSchema, pageResultSchema} from '../../common';
import {issueKeySchema} from '../issue/schemas';
import {createProjectSchema} from '../projects/schemas';

export const importMaxFileBytes = 60 * 1024;
export const importMaxColumns = 100;
export const importMaxRows = 10_000;

export const importDelimiterSchema = z.enum([',', ';', '\t', '|']);
export const importProjectFields = [
  'title', 'description', 'type', 'status', 'priority', 'assignee', 'labels', 'dueDate', 'sourceId', 'parent',
  'components', 'versions', 'fixVersions', 'comments', 'worklogs', 'links', 'attachments', 'sprint',
  'originalEstimate', 'remainingEstimate', 'storyPoints', 'customFields',
] as const;
export const importSystemFields = [
  ...importProjectFields, 'issueKey', 'projectKey', 'projectName', 'reporter',
] as const;
const field = z.enum(importSystemFields);
export const importRepeatableFields = ['labels', 'components', 'versions', 'fixVersions', 'comments', 'worklogs', 'links', 'attachments'] as const;
export const importHeaderSchema = z.string().max(255).regex(/^[^\0\p{Cs}]*$/u);
const cell = z.string().max(20000).regex(/^[^\0\p{Cs}]*$/u);

const column = z.object({
  index: taskcupNumber().int().min(0).max(importMaxColumns - 1),
  header: importHeaderSchema,
  field,
  values: z.array(z.object({from: cell, to: cell}).strict()).max(100).optional(),
}).strict();
export const importMappingSchema = z.object({
  version: z.literal(1),
  delimiter: importDelimiterSchema,
  columns: z.array(column).min(1).max(importMaxColumns),
}).strict().superRefine(({columns}, context) => {
  const sources = new Set<number>();
  const targets = new Set<string>();
  const repeatable = new Set<string>(importRepeatableFields);
  for (const [index, assignment] of columns.entries()) {
    if (sources.has(assignment.index))
      context.addIssue({code:'custom',path:['columns',index,'index'],message:'Map a source column once'});
    if (targets.has(assignment.field) && !repeatable.has(assignment.field))
      context.addIssue({code:'custom',path:['columns',index,'field'],message:'This field accepts one source column'});
    const valueSources = assignment.values?.map(value => value.from) ?? [];
    if (new Set(valueSources).size !== valueSources.length)
      context.addIssue({code:'custom',path:['columns',index,'values'],message:'Map each source value once'});
    sources.add(assignment.index);
    targets.add(assignment.field);
  }
  if (!targets.has('title')) context.addIssue({code:'custom',path:['columns'],message:'Map a title column'});
});
export type ImportMapping = z.output<typeof importMappingSchema>;
export type ImportField = z.output<typeof field>;

const content = z.string().min(1).max(importMaxFileBytes)
  .refine(value => new TextEncoder().encode(value).byteLength <= importMaxFileBytes);
export const importCsvMappingRequestSchema = z.object({
  format: z.literal('csv'), content,
  delimiter: importDelimiterSchema.optional().describe('Uses the mapping delimiter when provided and otherwise defaults to a comma.'),
  mapping: importMappingSchema.optional(),
}).strict();
export const importPreviewRequestSchema = z.discriminatedUnion('format', [
  importCsvMappingRequestSchema,
  z.object({format: z.literal('json'), content}).strict(),
]);
export type ImportPreviewRequest = z.output<typeof importPreviewRequestSchema>;

const entities = z.object({
  projects: taskcupNumber().int().nonnegative(), users: taskcupNumber().int().nonnegative(), components: taskcupNumber().int().nonnegative(),
  versions: taskcupNumber().int().nonnegative(), links: taskcupNumber().int().nonnegative(), comments: taskcupNumber().int().nonnegative(),
  worklogs: taskcupNumber().int().nonnegative(),
}).strict();
export const importProblemSchema = z.object({
  row: taskcupNumber().int().positive(),
  section: z.enum(['projects','users','links']).optional(),
  field: field.optional(),
  code: z.enum(['INVALID_FIELD','COLUMN_COUNT','DUPLICATE_REFERENCE','UNKNOWN_REFERENCE','CIRCULAR_REFERENCE','NOT_ALLOWED',
    'INVALID_CSV_ROW','AMBIGUOUS_REFERENCE','WRITE_FAILED','CONFLICT']),
}).strict();
export const importPreviewSchema = z.object({
  columns: z.array(importHeaderSchema),
  total: taskcupNumber().int().nonnegative(),
  valid: taskcupNumber().int().nonnegative().nullable(),
  problemCount: taskcupNumber().int().nonnegative(),
  problems: z.array(importProblemSchema).max(100),
  entities,
}).strict();
export type ImportPreview = z.output<typeof importPreviewSchema>;
export type ImportProblem = z.output<typeof importProblemSchema>;
export const importJobReportSchema = importPreviewSchema.extend({problems:z.array(importProblemSchema)});

export const importNameSchema = nameSchema.regex(/^[^\p{Cs}]*$/u);
export const importSavedMappingInputSchema = z.object({
  name:importNameSchema, mapping:importMappingSchema,
}).strict();
const revision = taskcupNumber().int().min(1).max(2_147_483_647);
export const importSavedMappingUpdateSchema = importSavedMappingInputSchema.extend({version:revision});
export const importSavedMappingDeleteSchema = z.object({
  version:taskcupPipeline(taskcupPipeline(z.string().max(10).regex(/^[1-9]\d*$/).transform(Number)).pipe(revision)),
}).strict();
export const importSavedMappingSchema = importSavedMappingUpdateSchema.extend({id:idSchema});
export const importSavedMappingPageSchema = pageResultSchema(importSavedMappingSchema);
export type ImportSavedMapping = z.output<typeof importSavedMappingSchema>;

export const importProviderSchema = z.enum([
  'trello','asana','monday','clickup','bugzilla','github','mantis','redmine','trac','pivotal','fogbugz',
]);
export type ImportProvider = z.output<typeof importProviderSchema>;
export const importFileFormatSchema = z.enum(['csv','json',...importProviderSchema.options]);
export const importFileEncodingSchema = z.enum(['auto','utf-8','windows-1251','utf-16le','utf-16be']);
export const importJobInputSchema = z.object({
  format:importFileFormatSchema, encoding:importFileEncodingSchema.default('auto'),
  mode:z.enum(['preview','import']), delimiter:importDelimiterSchema.optional(), mapping:importMappingSchema.optional(),
  dateFormat:z.enum(['iso','yyyy-MM-dd','dd.MM.yyyy','dd/MM/yyyy','MM/dd/yyyy']).default('iso'),
  createUsers:z.boolean().default(false),
  grantProjectRoles:z.boolean().default(false),
}).strict();
export const importRunInputSchema = z.object({
  sourceMatches:z.enum(['create','update','skip']).default('create'),
}).strict();
export type ImportSourceMatches = z.output<typeof importRunInputSchema>['sourceMatches'];
const sourcePlan = z.object({
  create:taskcupNumber().int().nonnegative(),update:taskcupNumber().int().nonnegative(),
  skip:taskcupNumber().int().nonnegative(),possible:taskcupNumber().int().nonnegative(),
}).strict();
export type ImportJobInput = z.input<typeof importJobInputSchema>;
export type ImportJobOptions = z.output<typeof importJobInputSchema>;
export const importJobSchema = z.object({
  id:idSchema, state:z.enum(['queued','validating','ready','importing','completed','cancelled','failed']),
  mode:importJobInputSchema.shape.mode, processed:taskcupNumber().int().nonnegative(), total:taskcupNumber().int().nonnegative(),
  created:taskcupNumber().int().nonnegative(), updated:taskcupNumber().int().nonnegative(),
  skipped:taskcupNumber().int().nonnegative(), errorCode:z.string().nullable(),
  report:importPreviewSchema.nullable(),
  sourceValues:z.array(z.object({index:taskcupNumber().int().nonnegative(), values:z.array(cell), truncated:z.boolean()})),
  sourceWarnings:z.array(z.object({
    row:taskcupNumber().int().positive(),issueKey:issueKeySchema,kind:z.enum(['update','possible']).optional(),
  }).strict()).max(100).default([]),
  sourcePlan:sourcePlan.nullable().default(null),
}).strict();
export type ImportJob = z.output<typeof importJobSchema>;

export const importSettingsSchema = z.object({
  maxFileBytes:taskcupNumber().int().min(1024).max(1024 ** 3),
  maxUnpackedBytes:taskcupNumber().int().min(1024 ** 2).max(16 * 1024 ** 3)
    .describe('Largest total size of the parts read from one workbook after decompression.'),
  maxSheetRows:taskcupNumber().int().min(1).max(1_048_576).describe('Largest number of rows read from one worksheet.'),
  activePerUser:taskcupNumber().int().min(1).max(32),
  activePerProject:taskcupNumber().int().min(1).max(32),
  allowUserCreation:z.boolean(),
  allowProjectRoleGrants:z.boolean(),
  version:revision,
}).strict();
export type ImportSettings = z.output<typeof importSettingsSchema>;

const providerCredential = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/)
  .describe('Provider credential. Stored encrypted and never returned.');
export const importConnectionInputSchema = z.object({
  provider:importProviderSchema,
  baseUrl:z.string().max(1024).check(urlCheck).optional().describe('Provider instance root or official API base URL.'),
  token:providerCredential,
  account:providerCredential.optional().describe('Trello application key or Trac API username.'),
}).strict();
export const importConnectionSchema = z.object({id:idSchema,provider:importProviderSchema}).strict();
export type ImportConnection = z.output<typeof importConnectionSchema>;

// Provider IDs can contain up to two safe path segments (GitHub owner/repository).
export const importProviderSourceIdSchema = z.string().min(1).max(241)
  .regex(/^[A-Za-z0-9_-][A-Za-z0-9_.:-]{0,119}(?:\/(?!\.{1,2}$)[A-Za-z0-9_.-]{1,120})?$/);
export const importProviderSourceQuerySchema = z.object({
  cursor:z.string().min(1).max(4096).optional(),
  parent:importProviderSourceIdSchema.optional(),
  limit:taskcupCoercedNumber().int().min(1).max(100).default(50),
}).strict();
const providerSource = z.object({
  id:importProviderSourceIdSchema,name:z.string().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u),selectable:z.boolean(),
}).strict();
export const importProviderSourcePageSchema = z.object({items:z.array(providerSource),nextCursor:z.string().nullable()}).strict();
export type ImportProviderSourcePage = z.output<typeof importProviderSourcePageSchema>;

export const importRemoteJobInputSchema = z.object({
  connectionId:idSchema,sourceId:importProviderSourceIdSchema,
  destination:z.object({key:createProjectSchema.shape.key,name:importNameSchema.optional()}).strict().optional(),
  options:importJobInputSchema.extend({format:z.literal('json')}),
}).strict();
export type ImportRemoteJobInput = z.input<typeof importRemoteJobInputSchema>;
