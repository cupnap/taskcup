import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, pageSchema} from '../../common';
import {storyPointsSchema} from '../board/schemas';
import {createIssueSchema} from '../issue/schemas';
import {issueVersionIdsSchema} from '../releases/schemas';
import {worklogMaxSeconds} from '../worklog/schemas';
import {planNamedSchema, planTargetDatesSchema, planVersionSchema, planViewSettingsSchema} from './definitions';
import {planScenarioColorSchema} from './scenario-color';

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const scenarioColor = planScenarioColorSchema.nullable().optional();
export const planScenarioCreateSchema = planNamedSchema.extend({copyFrom:id.optional(),color:scenarioColor});
export const planScenarioUpdateSchema = planNamedSchema.partial().extend({
  version:planVersionSchema,color:scenarioColor,
}).refine(({name,color}) => name !== undefined || color !== undefined, 'Supply a scenario name or color');
export const planVersionQuerySchema = z.object({
  version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[0-9]+$/).transform(Number)).pipe(planVersionSchema)),
}).strict();

const changeFields = z.object({
  targetDates: planTargetDatesSchema.partial(),
  parentId: id.nullable(),
  sprintId: id.nullable(),
  assigneeId: id.nullable(),
  team: id.nullable(),
  storyPoints: storyPointsSchema,
  originalEstimate: taskcupNumber().int().min(0).max(worklogMaxSeconds).nullable(),
  fixVersions: issueVersionIdsSchema,
}).partial().strict();

export const planDraftCreateSchema = z.object({
  version:planVersionSchema,
  projectId:id,
  issue:createIssueSchema.omit({captcha:true,securityLevelId:true}),
  sprintId:id.nullable().optional(),
}).strict();
export const planDraftCreateResultSchema = z.object({id:idSchema,version:planVersionSchema}).strict();

export const planDraftPatchSchema = changeFields.refine(
  ({targetDates, ...fields}) => Object.keys(fields).length > 0 || !!targetDates && Object.keys(targetDates).length > 0,
  'Supply at least one changed field',
);
export const planDraftBatchSchema = z.object({
  version: planVersionSchema,
  edits: z.array(z.object({
    issueId: id,
    revision: z.string().min(1).max(32).regex(/^[0-9.: -]+$/),
    patch: planDraftPatchSchema.nullable(),
  }).strict()).min(1).max(50).refine(edits => new Set(edits.map(({issueId}) => issueId)).size === edits.length,
    'Each work item may occur once'),
}).strict();
export const planDraftReviewQuerySchema = pageSchema;
const reviewedReference = z.object({before:z.string().nullable(),after:z.string().nullable()}).strict();
export const planDraftReviewItemSchema = z.object({
  issueId: idSchema, key: z.string(), title: z.string(), before: changeFields,
  patch: changeFields, revision: z.string(), conflict: z.boolean(), canEdit: z.boolean(),
  draftKind: z.enum(['create','update']).optional(),
  author: z.object({id:idSchema,name:z.string()}).strict().nullable(),
  outsidePlan: z.boolean(),
  references:z.object({parentId:reviewedReference.optional(),sprintId:reviewedReference.optional()}).strict().optional(),
}).strict();
export const planDraftReviewSchema = z.object({
  version: planVersionSchema,
  items: planDraftReviewItemSchema.array(),
  nextCursor: z.string().nullable(),
}).strict();
export const planDraftCommitSchema = z.object({
  version: planVersionSchema,
  issueIds: id.array().min(1).max(50).refine(ids => new Set(ids).size === ids.length, 'Select each work item once'),
}).strict();
export const planDraftCommitResultSchema = z.object({
  version: planVersionSchema, committed: taskcupNumber().int().positive(),
}).strict();
export const planSavedViewCreateSchema = planNamedSchema.extend({settings:planViewSettingsSchema});
export const planSavedViewUpdateSchema = planSavedViewCreateSchema.partial().extend({version:planVersionSchema}).refine(
  ({name,settings}) => name !== undefined || settings !== undefined, 'Supply at least one changed field',
);
export const planSavedViewDefaultInputSchema = z.object({
  version:planVersionSchema, viewId:id.nullable().describe('Set null to restore the built-in timeline'),
}).strict();
export const planSavedViewDefaultResultSchema = z.object({
  version:planVersionSchema, defaultViewId:idSchema.nullable(),
}).strict();

export {planScenarioColorSchema, type PlanScenarioColor} from './scenario-color';
export type PlanDraftPatch = z.infer<typeof planDraftPatchSchema>;
export type PlanDraftCreate = z.infer<typeof planDraftCreateSchema>;
export type PlanDraftCreateResult = z.infer<typeof planDraftCreateResultSchema>;
export type PlanDraftBatch = z.infer<typeof planDraftBatchSchema>;
export type PlanDraftCommit = z.infer<typeof planDraftCommitSchema>;
export type PlanDraftReviewItem = z.infer<typeof planDraftReviewItemSchema>;
export type PlanDraftReview = z.infer<typeof planDraftReviewSchema>;
export type PlanSavedViewCreate = z.infer<typeof planSavedViewCreateSchema>;
export type PlanSavedViewUpdate = z.infer<typeof planSavedViewUpdateSchema>;
export type PlanSavedViewDefaultInput = z.infer<typeof planSavedViewDefaultInputSchema>;
