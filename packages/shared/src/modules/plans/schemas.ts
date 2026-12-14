import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {optionalWithoutDefault} from '../../validation';
import {idSchema, pageResultSchema} from '../../common';
import {startDateSchema} from '../issue-extras/schemas';
import {planScenarioColorSchema} from './scenario-color';
import {planCustomGroupingSchema, planGroupingSchema, planNameSchema, planTargetDatesSchema,
  planVersionSchema, planViewSettingsSchema} from './definitions';

export {planCustomGroupingSchema, planGroupingSchema, planNamedSchema, planTargetDatesSchema, planVersionSchema,
  planViewKindSchema, planViewSettingsSchema, type PlanCustomGrouping, type PlanGrouping} from './definitions';

export const planSourceSchema = z.object({kind: z.enum(['project','board','filter']), id: idSchema}).strict();
export const planSourceKey = ({kind,id}: PlanSource) => kind + '/' + id.toLowerCase();
const planAccessSchema = z.enum(['private','authenticated']);
const description = z.string().max(4000).regex(/^[^\0\p{Cs}]*$/u);
const statusCategories = z.enum(['todo','in_progress','done']);
const sourceLimit = 50;
const uniqueSources = (entries: PlanSource[]) => new Set(entries.map(planSourceKey)).size === entries.length;
const sourceList = planSourceSchema.array().min(1).max(sourceLimit).refine(uniqueSources, 'Sources must be unique');
export const planShareSchema = z.object({
  kind: z.enum(['user','group']), id: idSchema, role: z.enum(['viewer','editor']),
}).strict();
const shareList = planShareSchema.array().max(100).refine(
  entries => new Set(entries.map(({kind,id}) => kind + '/' + id.toLowerCase())).size === entries.length,
  'Share recipients must be unique',
);
export const planExclusionsSchema = z.object({
  completedBeforeDays: taskcupNumber().int().min(0).max(3650).nullable().default(null),
  typeIds: idSchema.array().max(100).default([]),
  statusIds: idSchema.array().max(100).default([]),
  issueIds: idSchema.array().max(500).default([]),
}).strict();
export const planCreateSchema = z.object({
  name: planNameSchema, description: description.default(''), sources: sourceList,
  access: planAccessSchema.default('private'), shares: shareList.default([]),
  exclusions: planExclusionsSchema.prefault({}),
}).strict();
export const planUpdateSchema = planCreateSchema.partial().extend({
  description: optionalWithoutDefault(planCreateSchema.shape.description),
  access: optionalWithoutDefault(planCreateSchema.shape.access),
  shares: optionalWithoutDefault(planCreateSchema.shape.shares),
  exclusions: optionalWithoutDefault(planCreateSchema.shape.exclusions),
  version: planVersionSchema,
  sources: sourceList.optional().describe('Upsert and order these sources. Omitted sources are retained.'),
  removedSources: planSourceSchema.array().min(1).max(sourceLimit).refine(uniqueSources, 'Sources must be unique')
    .optional().describe('Explicitly remove readable sources. Supply sources with the remaining order.'),
}).strict().refine(({sources,removedSources}) => {
  if (!removedSources) return true;
  const removed = new Set(removedSources.map(planSourceKey));
  return sources?.every(source => !removed.has(planSourceKey(source))) ?? false;
}, {path:['removedSources'],message:'Removed sources require a source list and cannot be retained'});
export const planSummarySchema = z.object({
  id: idSchema, ownerId: idSchema, name: planNameSchema, description, access: planAccessSchema,
  version: planVersionSchema, canEdit: z.boolean(), canManage: z.boolean(),
});
export const planSchema = planSummarySchema.extend({
  sources: planSourceSchema.array(),
  sourcesIncomplete: z.boolean().optional(),
  shares: planShareSchema.array(),
  exclusions: planExclusionsSchema,
  defaultScenarioId: idSchema,
  defaultViewId: idSchema.nullable(),
});
export const planDirectorySchema = pageResultSchema(planSummarySchema);
export const planDeleteSchema = z.object({version: planVersionSchema}).strict();

export const planTargetDatePatchSchema = planTargetDatesSchema.partial().extend({
  expected: planTargetDatesSchema.optional(),
}).refine(
  ({start,end}) => !start || !end || start <= end, 'Target start must be on or before target end',
);

export const planGroupingFieldsSchema = z.object({
  fields:z.array(z.object({id:planCustomGroupingSchema,name:z.string()})),
});
export const planScenarioSchema = z.object({
  id: idSchema, name: planNameSchema, isDefault: z.boolean(), version: planVersionSchema, color:planScenarioColorSchema.nullable(),
});
export const planSavedViewSchema = z.object({
  id: idSchema, name: planNameSchema, settings: planViewSettingsSchema, version: planVersionSchema,
});

export const planWorkItemSchema = z.object({
  id: idSchema, projectId: idSchema, key: z.string(), title: z.string(),
  parentId: idSchema.nullable(), level: taskcupNumber().int(), type: z.string(), status: z.string(),
  parentKey: z.string().nullable().optional(), parentTitle: z.string().nullable().optional(),
  typeId: idSchema, statusId: idSchema, project: z.string(),
  statusCategory: statusCategories, priority: z.string().nullable(),
  assigneeId: idSchema.nullable(), assignee: z.string().nullable(),
  teamId: idSchema.nullable(), team: z.string().nullable(),
  sprintId: idSchema.nullable(), sprint: z.string().nullable(),
  releases: z.array(z.object({id:idSchema,name:z.string(),date:startDateSchema.optional(),released:z.boolean().optional()})),
  sprintBoardId: idSchema.nullable(), sprintStart: startDateSchema, sprintEnd: startDateSchema,
  sprintStatus: z.enum(['planned','active','completed']).nullable().optional(),
  targetDates: planTargetDatesSchema, start: startDateSchema, end: startDateSchema,
  ownStart: startDateSchema, ownEnd: startDateSchema,
  estimate: taskcupNumber().nullable(), rolledUpEstimate: taskcupNumber().nullable(),
  originalEstimate: taskcupNumber().nullable(), rolledUpOriginalEstimate: taskcupNumber().nullable(),
  canEdit: z.boolean(), revision: z.string(),
  draftKind: z.enum(['create','update']).nullable().optional(),
  groupValues:taskcupRecord(planGroupingSchema,z.array(z.string())).optional(),
  warnings: z.array(z.enum(['overdue','parentDates','invalidDates','sprintDates'])),
});
export const planDependencySchema = z.object({
  id: idSchema, fromId: idSchema.describe('Blocking work item'), toId: idSchema.describe('Blocked work item'),
  fromKey: z.string(), toKey: z.string(), conflict: z.boolean(),
});

export const planWorkSummarySchema = z.object({
  total: taskcupNumber().int().nonnegative(),
  done: taskcupNumber().int().nonnegative(),
  scheduled: taskcupNumber().int().nonnegative().describe('Items scheduled directly, through a sprint, or through a release'),
  overdue: taskcupNumber().int().nonnegative(),
  dependencyConflicts: taskcupNumber().int().nonnegative(),
  parentDateConflicts: taskcupNumber().int().nonnegative(),
  sprintDateConflicts: taskcupNumber().int().nonnegative(),
});

export type PlanSource = z.infer<typeof planSourceSchema>;
export type PlanCreate = z.infer<typeof planCreateSchema>;
export type PlanUpdate = z.infer<typeof planUpdateSchema>;
export type Plan = z.infer<typeof planSchema>;
export type PlanSummary = z.infer<typeof planSummarySchema>;
export type PlanScenario = z.infer<typeof planScenarioSchema>;
export type PlanSavedView = z.infer<typeof planSavedViewSchema>;
export type PlanViewSettings = z.infer<typeof planViewSettingsSchema>;
export type PlanWorkItem = z.infer<typeof planWorkItemSchema>;
export type PlanDependency = z.infer<typeof planDependencySchema>;
export type PlanWorkSummary = z.infer<typeof planWorkSummarySchema>;
export type PlanTargetDates = z.infer<typeof planTargetDatesSchema>;
export type PlanTargetDatePatch = z.infer<typeof planTargetDatePatchSchema>;
export * from './planning';
export * from './scenarios';
export {planOperationSchema} from './catalog';
