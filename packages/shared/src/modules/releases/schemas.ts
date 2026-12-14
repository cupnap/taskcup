import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema, nameSchema, searchPageSchema } from '../../common';

const date = z.string().date().refine(value => !value.startsWith('0000'));
const description = z.string().trim().max(4000).regex(/^[^\0]*$/);
const versionFields = z.object({
  name: nameSchema,
  description,
  startDate: date.nullable(),
  releaseDate: date.nullable(),
}).strict();
const orderedDates = ({startDate, releaseDate}: {startDate?: string | null; releaseDate?: string | null}) =>
  !startDate || !releaseDate || startDate <= releaseDate;

export const createVersionBaseSchema = versionFields.extend({
  description: description.default(''),
  startDate: date.nullable().default(null),
  releaseDate: date.nullable().default(null),
});
export const createVersionSchema = createVersionBaseSchema.refine(orderedDates, {path: ['releaseDate'], message: 'Release date must be on or after the start date'});
export const updateVersionSchema = versionFields.partial()
  .refine(value => Object.keys(value).length > 0, {message: 'Provide at least one version field'})
  .refine(orderedDates, {path: ['releaseDate'], message: 'Release date must be on or after the start date'});
export const releaseOperationSchema = z.enum([
  'create', 'update', 'release', 'unrelease', 'archive', 'unarchive', 'delete', 'merge',
  'reorder', 'kanbanRelease', 'approvers', 'approval',
]);
export const versionStatusSchema = z.enum(['unreleased', 'released', 'archived']);
export const versionListSchema = searchPageSchema.extend({status: versionStatusSchema.optional()});
export const versionPositionSchema = z.object({beforeId: idSchema.nullable()}).strict();
export const releaseVersionSchema = z.object({releaseDate: date.optional(), moveToId: idSchema.optional()}).strict();
export const mergeVersionSchema = z.object({targetId: idSchema}).strict();
export const deleteVersionSchema = z.object({targetId: idSchema.optional()}).strict();
export const issueVersionIdsSchema = z.array(taskcupPipeline(idSchema.transform(id => id.toLowerCase()))).max(100)
  .refine(ids => new Set(ids).size === ids.length, {message: 'Select each version once'});

export const releaseProgressSchema = z.object({
  todo: taskcupNumber().int(), inProgress: taskcupNumber().int(), done: taskcupNumber().int(),
});
export const versionSchema = versionFields.extend({
  id: idSchema,
  projectId: idSchema,
  released: z.boolean(),
  archived: z.boolean(),
  status: versionStatusSchema,
  position: taskcupNumber().int(),
  progress: releaseProgressSchema,
  transferId: idSchema.optional(),
});

export type CreateVersion = z.output<typeof createVersionSchema>;
export type UpdateVersion = z.output<typeof updateVersionSchema>;
export type ReleaseVersionInput = z.output<typeof releaseVersionSchema>;
export type ReleaseVersion = z.output<typeof versionSchema>;
export type ReleaseProgress = z.output<typeof releaseProgressSchema>;

export const versionOptionListSchema = versionListSchema.extend({
  ids: taskcupPipeline(taskcupPipeline(z.string().max(3700).transform(value => value.split(','))).pipe(issueVersionIdsSchema)).optional(),
});
export const versionOptionSchema = versionSchema.pick({
  id: true, name: true, status: true, released: true, archived: true, position: true,
});
export type ReleaseVersionOption = z.output<typeof versionOptionSchema>;

export const releaseIssueSchema = z.object({
  id: idSchema, key: z.string(), title: z.string(),
  type: z.object({id: idSchema, name: z.string()}),
  status: z.object({name: z.string(), category: z.enum(['todo','in_progress','done'])}),
  openPullRequests: taskcupNumber().int().nonnegative().nullable(),
});
export const releaseNotesQuerySchema = z.object({format: z.enum(['text','html']).default('text')}).strict();
export const releaseNotesSchema = z.object({format: releaseNotesQuerySchema.shape.format, content: z.string()});
export type ReleaseIssue = z.output<typeof releaseIssueSchema>;
export type ReleaseNotes = z.output<typeof releaseNotesSchema>;

const approverDescription = description.max(1000);
const approverEntry = z.object({
  userId: taskcupPipeline(idSchema.transform(value => value.toLowerCase())),
  description: approverDescription.default(''),
}).strict();
export const releaseApproverPatchSchema = z.object({
  items: z.array(approverEntry).max(100)
    .refine(items => new Set(items.map(({userId}) => userId)).size === items.length, {message: 'Select each approver once'}),
}).strict();
export const releaseApprovalSchema = z.discriminatedUnion('state', [
  z.object({state: z.literal('approved')}).strict(),
  z.object({state: z.literal('declined'), reason: approverDescription.optional()}).strict(),
]);
export const releaseApproverSchema = approverEntry.extend({
  name: z.string(),
  state: z.enum(['waiting','approved','declined']),
  reason: z.string().nullable(),
});
export const releaseApproversSchema = z.object({items: z.array(releaseApproverSchema), canManage: z.boolean()});
export const releaseApproverCandidateSchema = z.object({id: idSchema, name: z.string()});
export type ReleaseApprover = z.output<typeof releaseApproverSchema>;
export type ReleaseApprovers = z.output<typeof releaseApproversSchema>;

export const versionTransferSchema = z.object({
  id: idSchema,
  transferId: idSchema,
  state: z.enum(['queued','running','completed','failed']),
});
export type VersionTransfer = z.output<typeof versionTransferSchema>;
