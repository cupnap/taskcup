import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, optionalWithoutDefault} from '../../validation';
import {idSchema, nameSchema, pageResultSchema, searchPageSchema} from '../../common';
import {issueKeySchema} from '../issue/schemas';

export const goalIdSchema = taskcupPipeline(idSchema.transform(id => id.toLowerCase()));
const text = z.string().trim().max(10000).regex(/^[^\0\p{Cs}]*$/u);
const goalName = nameSchema.regex(/^[^\0\p{Cs}\r\n]*$/u);
const targetDate = z.string().date().refine(value => !value.startsWith('0000')).nullable();
export const goalStatusSchema = z.enum(['pending', 'on_track', 'at_risk', 'off_track', 'achieved', 'paused', 'dropped']);
export const goalScoreSchema = taskcupNumber().min(0).max(1).multipleOf(0.1);
export const goalScoreStatus = (score: number) => score < 0.4 ? 'off_track' : score < 0.7 ? 'at_risk' : 'on_track';
export const scoredGoalStatuses = ['off_track','at_risk','on_track'] as const;
export const goalOptionSchema = z.object({id: goalIdSchema, name: goalName});
export const goalCreateSchema = z.object({
  name: goalName,
  description: text.default(''),
  parentId: goalIdSchema.nullable().default(null),
  ownerId: goalIdSchema.optional(),
  targetDate: targetDate.optional(),
}).strict();
const version = taskcupNumber().int().positive().max(2147483647);
export const goalPatchSchema = goalCreateSchema.partial().extend({
  description: optionalWithoutDefault(goalCreateSchema.shape.description),
  parentId: optionalWithoutDefault(goalCreateSchema.shape.parentId),
  version, archived: z.boolean().optional(),
}).strict();
export const goalViewSchema = goalOptionSchema.extend({
  projectId: goalIdSchema,
  description: text,
  parentId: goalIdSchema.nullable(),
  ownerId: goalIdSchema,
  ownerName: z.string().optional(),
  targetDate,
  archivedAt: z.string().check(dateTimeCheck).nullable(),
  status: goalStatusSchema,
  score: goalScoreSchema.nullable(),
  version,
});
export const goalPageSchema = searchPageSchema.extend({parentId: goalIdSchema.optional()});
export const goalListSchema = pageResultSchema(goalViewSchema);
export const goalLinkIdsSchema = z.array(goalIdSchema).max(100)
  .refine(ids => new Set(ids).size === ids.length, 'Choose each goal only once');
export const goalLinkPatchSchema = z.object({ids: goalLinkIdsSchema, expected: goalLinkIdsSchema}).strict();
export const goalOptionsSchema = pageResultSchema(goalOptionSchema.extend({
  projectId: goalIdSchema, projectName: z.string(), status: goalStatusSchema,
}));
export const goalHomeProjectsSchema = pageResultSchema(goalOptionSchema.extend({
  key: z.string(),
  status: goalStatusSchema,
  lastUpdateAt: z.string().check(dateTimeCheck).nullable(),
  following: z.boolean(),
}));
export const goalLinkedIssuesSchema = pageResultSchema(z.object({
  id: goalIdSchema, key: issueKeySchema, projectId: goalIdSchema, title: z.string(),
}));

export const goalUpdateInputSchema = z.object({
  status: goalStatusSchema,
  body: taskcupPipeline(text.pipe(z.string().min(1))),
  score: goalScoreSchema.nullable().optional(),
}).strict();
export const goalUpdatePatchSchema = goalUpdateInputSchema.extend({version});
export const goalUpdateDeleteSchema = z.object({version}).strict();
export const goalUpdateViewSchema = goalUpdateInputSchema.extend({
  id: goalIdSchema,
  projectId: goalIdSchema,
  goalId: goalIdSchema.nullable(),
  authorId: goalIdSchema,
  authorName: z.string().optional(),
  createdAt: z.string().check(dateTimeCheck),
  updatedAt: z.string().check(dateTimeCheck).nullable(),
  version,
});
export const goalUpdateListSchema = pageResultSchema(goalUpdateViewSchema);
export const goalHomeFeedSchema = pageResultSchema(goalUpdateViewSchema.extend({
  projectName: z.string(), goalName: z.string().nullable(), homeProject: z.literal(true).optional(),
}));
export const goalFollowSchema = z.object({following: z.boolean()}).strict();
const goalHistoryField = z.enum(['name', 'ownerId', 'parentId', 'targetDate', 'status', 'score', 'archivedAt']);
const goalHistoryValue = taskcupUnion([z.string(),goalScoreSchema]).nullable();
export const goalHistoryEntrySchema = z.object({
  id: goalIdSchema,
  actorId: goalIdSchema,
  actorName: z.string().optional(),
  createdAt: z.string().check(dateTimeCheck),
  changes: z.array(z.object({
    field: goalHistoryField, before: goalHistoryValue, after: goalHistoryValue,
    beforeLabel: z.string().optional(), afterLabel: z.string().optional(),
  })),
});
export const goalHistoryListSchema = pageResultSchema(goalHistoryEntrySchema);

const homeAccess = z.object({userId: goalIdSchema, level: z.enum(['view','edit'])}).strict();
export const homeProjectCreateSchema = z.object({
  name: goalName, description: text.default(''), ownerId: goalIdSchema.optional(),
  restricted: z.boolean().default(false),
  projectIds: goalLinkIdsSchema.default([]), goalIds: goalLinkIdsSchema.default([]),
  access: z.array(homeAccess).max(100).refine(items => new Set(items.map(item => item.userId)).size === items.length).default([]),
}).strict();
export const homeProjectPatchSchema = homeProjectCreateSchema.partial().extend({
  description: optionalWithoutDefault(homeProjectCreateSchema.shape.description),
  restricted: optionalWithoutDefault(homeProjectCreateSchema.shape.restricted),
  projectIds: optionalWithoutDefault(homeProjectCreateSchema.shape.projectIds),
  goalIds: optionalWithoutDefault(homeProjectCreateSchema.shape.goalIds),
  access: optionalWithoutDefault(homeProjectCreateSchema.shape.access),
  version, archived: z.boolean().optional(),
}).strict();
export const homeProjectSummarySchema = goalOptionSchema.extend({
  status: goalStatusSchema, ownerId: goalIdSchema, following: z.boolean(), archived: z.boolean(), restricted: z.boolean(),
});
export const homeProjectViewSchema = homeProjectSummarySchema.extend({
  description: text, version, ownerName: z.string().optional(), canEdit: z.boolean(),
  projects: z.array(goalOptionSchema.extend({key: z.string()})),
  goals: z.array(goalOptionSchema.extend({projectId: goalIdSchema})),
  access: z.array(homeAccess.extend({name: z.string()})).optional(),
});
export const homeProjectDirectorySchema = pageResultSchema(homeProjectSummarySchema);
export const homeProjectUpdateSchema = goalUpdateInputSchema.omit({score: true});
export const homeProjectUpdatePatchSchema = homeProjectUpdateSchema.extend({version});
export type HomeProject = z.infer<typeof homeProjectViewSchema>;
export type HomeProjectCreate = z.infer<typeof homeProjectCreateSchema>;
export type HomeProjectPatch = z.infer<typeof homeProjectPatchSchema>;
export type HomeProjectUpdate = z.infer<typeof homeProjectUpdateSchema>;
const weekDay = taskcupNumber().int().min(1).max(7);
const monthDay = taskcupNumber().int().min(1).max(31);
const goalScoringMode = z.enum(['simple','score']);
export const goalUpdateSettingsSchema = z.object({scoreMode:goalScoringMode});
export const goalScheduleSchema = z.object({
  enabled: z.boolean(), version, hour: taskcupNumber().int().min(0).max(23),
  projectReminderDay: weekDay, projectDigestDay: weekDay,
  goalReminderDay: monthDay, goalDigestDay: monthDay, scoreMode: goalScoringMode,
}).strict();
export type GoalScheduleSettings = z.infer<typeof goalScheduleSchema>;

export type Goal = z.infer<typeof goalViewSchema>;
export type GoalOption = z.infer<typeof goalOptionSchema>;
export type GoalCreate = z.infer<typeof goalCreateSchema>;
export type GoalPatch = z.infer<typeof goalPatchSchema>;
export type GoalPage = z.infer<typeof goalPageSchema>;
export type GoalUpdateInput = z.infer<typeof goalUpdateInputSchema>;
export type GoalUpdatePatch = z.infer<typeof goalUpdatePatchSchema>;
export type GoalUpdate = z.infer<typeof goalUpdateViewSchema>;
export type GoalHomeFeedItem = z.infer<typeof goalHomeFeedSchema>['items'][number];
export type GoalHistoryEntry = z.infer<typeof goalHistoryEntrySchema>;
export type GoalHomeProject = z.infer<typeof goalHomeProjectsSchema>['items'][number];
