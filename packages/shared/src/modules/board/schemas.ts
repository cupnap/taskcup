import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {createIssueSchema, issueSearchTextSchema, issueVersionSchema, type IssueCreation} from '../issue/schemas';
import {worklogFieldsSchema} from '../worklog/schemas';
import { z } from 'zod';
import { idSchema, nameSchema, pageSchema } from '../../common';
import { updateIssueSchema, type IssueStatus } from '../issue/schemas';

import {
  boardCardFieldSchema, boardColorSchema, boardCoverSchema, boardLaneIdSchema, boardPresentationSchema,
  type BoardPresentation,
} from './presentation';
export * from './presentation';

export const boardIdSchema = taskcupPipeline(idSchema.transform((value) => value.toLowerCase()));
export const boardKindSchema = z.enum(['scrum', 'kanban', 'business']);
export const boardSwimlanesSchema = z.enum(['none', 'assignee', 'epic', 'priority', 'project', 'story', 'subtask', 'query']);
export const boardGroupBySchema = z.enum(['none', 'assignee', 'priority', 'subtask', 'project', 'epic', 'category']);
export const storyPointsSchema = taskcupNumber().finite().nonnegative().nullable();
export const boardVersionSchema = taskcupNumber().int().min(1).max(2147483647);
const boardFlag = taskcupPipeline(z.enum(['true', 'false']).transform((value) => value === 'true'));

export const boardLocationSchema = z.object({kind: z.enum(['project', 'user']), id: boardIdSchema}).strict();
const administrators = z.array(boardIdSchema).max(100).refine(ids => new Set(ids).size === ids.length);
const boardComposition = {
  filterId: boardIdSchema.nullable().optional(),
  location: boardLocationSchema.optional(),
  administratorIds: administrators.optional(),
  administratorGroupIds: administrators.optional(),
};
export const createBoardSchema = z.object({name: nameSchema, kind: boardKindSchema, ...boardComposition}).strict();
export const createLocatedBoardSchema = createBoardSchema.extend({projectId: boardIdSchema});
export const boardDirectorySchema = pageSchema.extend({location: z.enum(['all', 'personal']).default('all')});
export const boardSystemSettingsSchema = z.object({parallelSprints: z.boolean()}).strict();
export const boardDeleteSchema = z.object({
  version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[1-9]\d{0,9}$/).transform(Number)).pipe(boardVersionSchema)).optional(),
}).strict();
export const boardCandidateQuerySchema = pageSchema.extend({
  kind: z.enum(['user', 'group']),
  q: z.string().trim().max(120).regex(/^[^\0]*$/).default(''),
});
export const boardCandidateSchema = z.object({id: idSchema, name: nameSchema});
export type BoardLocation = z.infer<typeof boardLocationSchema>;
const columnSchema = z.object({
  id: boardIdSchema.optional(),
  name: nameSchema,
  statusIds: z.array(boardIdSchema).max(200),
  wipLimit: taskcupNumber().int().min(0).max(2147483647).nullable(),
  wipMinimum: taskcupNumber().int().min(0).max(2147483647).nullable().optional(),
  backlog: z.boolean(),
}).strict();
export const addBoardStatusSchema = z.object({
  version: boardVersionSchema,
  name: nameSchema.regex(/^[^\0\p{Cs}\r\n]*$/u),
  category: z.enum(['todo', 'in_progress', 'done']),
}).strict();
export type AddBoardStatus = z.infer<typeof addBoardStatusSchema>;

export const boardQuickFilterLimit = 10;
const quickFilterSchema = z.object({
  id: boardIdSchema.optional(),
  name: nameSchema,
  q: z.string().trim().min(1).max(8192).regex(/^[^\0]*$/),
}).strict();
export const updateBoardSchema = z.object({
  name: nameSchema,
  version: boardVersionSchema,
  swimlanes: boardSwimlanesSchema,
  hideDoneAfterDays: taskcupNumber().int().min(1).max(3650).nullable().optional(),
  columns: z.array(columnSchema).min(1).max(50),
  presentation: boardPresentationSchema.optional(),
  ...boardComposition,
  quickFilters: z.array(quickFilterSchema).max(boardQuickFilterLimit).optional(),
}).strict().superRefine(({columns, quickFilters}, ctx) => {
  const ids = columns.flatMap(({id}) => id ? [id] : []);
  const statuses = columns.flatMap(({statusIds}) => statusIds);
  if (new Set(ids).size !== ids.length || new Set(statuses).size !== statuses.length)
    ctx.addIssue({code: 'custom', path: ['columns'], message: 'Map each column and status only once'});
  if (columns.some(({wipMinimum, wipLimit}) => wipMinimum != null && wipLimit != null && wipMinimum > wipLimit))
    ctx.addIssue({code: 'custom', path: ['columns'], message: 'Minimum WIP must not exceed maximum'});
  if (columns.filter(({backlog}) => backlog).length > 1)
    ctx.addIssue({code: 'custom', path: ['columns'], message: 'Only one backlog column is allowed'});
  if (quickFilters) {
    const ids = quickFilters.flatMap(({id}) => id ? [id] : []);
    const names = quickFilters.map(({name}) => name.toLowerCase());
    if (new Set(ids).size !== ids.length || new Set(names).size !== names.length)
      ctx.addIssue({code: 'custom', path: ['quickFilters'], message: 'Quick filters must have distinct names and IDs'});
  }
});

// A single query parameter arrives as a string; repeated parameters arrive as an array.
const quickFilterIds = z.preprocess(
  (value) => typeof value === 'string' ? [value] : value,
  z.array(boardIdSchema).min(1).max(boardQuickFilterLimit)
    .refine((ids) => new Set(ids).size === ids.length, 'Quick filter IDs must be distinct'),
).optional();

const filterFields = {
  quickFilterId: quickFilterIds,
  groupBy: boardGroupBySchema.optional(),
  sprintId: boardIdSchema.optional(),
  mine: boardFlag.optional(),
  recent: boardFlag.optional(),
  assigneeId: taskcupUnion([boardIdSchema, z.literal('unassigned')]).optional(),
  epicId: taskcupUnion([boardIdSchema, z.literal('none')]).optional(),
  versionId: taskcupUnion([boardIdSchema, z.literal('none')]).optional(),
  label: z.string().trim().min(1).max(64).regex(/^[^\0]*$/).optional(),
  text: issueSearchTextSchema.refine(text => text.length > 0).optional(),
};
export const boardFiltersSchema = z.object(filterFields).strict();
export const boardLanesQuerySchema = pageSchema.extend(filterFields);
export const boardCardsSchema = pageSchema.extend({
  ...filterFields,
  view: z.enum(['board', 'backlog']).default('board'),
  columnId: boardIdSchema.optional(),
  laneId: boardLaneIdSchema.optional(),
}).superRefine(({view, columnId, laneId}, ctx) => {
  if (view === 'backlog' && (columnId || laneId))
    ctx.addIssue({code: 'custom', message: 'Column and sprint filters must match the selected view'});
});

export const boardTransitionSnapshotSchema = z.object({
  statusId: boardIdSchema,
  columnId: boardIdSchema.nullable(),
  issueVersion: issueVersionSchema,
  workflowRevision: z.string().regex(/^[a-f0-9]{32}$/),
  screenRevision: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type BoardTransitionSnapshot = z.infer<typeof boardTransitionSnapshotSchema>;

export const boardMoveSchema = z.object({
  version: boardVersionSchema,
  issueIds: z.array(boardIdSchema).min(1).max(100),
  beforeId: boardIdSchema.optional(),
  afterId: boardIdSchema.optional(),
  columnId: boardIdSchema.optional(),
  sprintId: boardIdSchema.nullable().optional(),
  activeSprintId: boardIdSchema.optional(),
  statusId: boardIdSchema.optional(),
  fields: updateIssueSchema.optional(),
  transition: boardTransitionSnapshotSchema.optional(),
  rankWithin: z.object({
    statusIds: z.array(boardIdSchema).min(1).max(100).describe('Current issue statuses in issueIds order'),
    sprintId: boardIdSchema.nullable().optional(),
  }).strict().optional().describe('Change rank only if the issues are still in the expected column or sprint and statuses'),
}).strict().superRefine(({issueIds, beforeId, afterId, columnId, statusId, fields, sprintId, transition, rankWithin}, ctx) => {
  if (rankWithin && (rankWithin.statusIds.length !== issueIds.length ||
    (!columnId && rankWithin.sprintId === undefined) || statusId || fields || transition || sprintId !== undefined))
    ctx.addIssue({code: 'custom', path: ['rankWithin'], message: 'A rank-only move requires current placement and cannot include a transition or sprint assignment'});
  if (new Set(issueIds).size !== issueIds.length || (beforeId && issueIds.includes(beforeId)) ||
      (afterId && issueIds.includes(afterId)) || (beforeId && beforeId === afterId))
    ctx.addIssue({code: 'custom', path: ['issueIds'], message: 'Moved issues and rank anchors must be distinct'});
  if ((statusId && !columnId) || (fields && !statusId))
    ctx.addIssue({code: 'custom', message: 'A transition requires a destination column and status'});
  if (fields?.securityLevelId !== undefined)
    ctx.addIssue({code: 'custom', path: ['fields', 'securityLevelId'], message: 'Security level is available through the issue edit screen'});
  if (transition && (!fields || issueIds.length !== 1))
    ctx.addIssue({code: 'custom', path: ['transition'], message: 'A transition screen applies to one issue and requires submitted fields'});
  if (columnId && sprintId !== undefined)
    ctx.addIssue({code: 'custom', message: 'Select either a destination column or a sprint'});
});
export const boardEpicAssignmentSchema = z.object({
  issueIds: z.array(boardIdSchema).min(1).max(100).refine((ids) => new Set(ids).size === ids.length),
  epicId: boardIdSchema.nullable(),
}).strict();

export const boardInlineIssueSchema = createIssueSchema.extend({
  version: boardVersionSchema,
  columnId: boardIdSchema.optional(),
  sprintId: boardIdSchema.optional(),
});
export type BoardInlineIssue = z.infer<typeof boardInlineIssueSchema>;
export type BoardInlineIssueResult = IssueCreation & {outsideBoard?: true};

export const boardVersionAssignmentSchema = z.object({
  issueIds: z.array(boardIdSchema).min(1).max(100).refine((ids) => new Set(ids).size === ids.length),
  versionId: boardIdSchema.nullable(),
}).strict();

export type BoardVersionAssignment = z.infer<typeof boardVersionAssignmentSchema>;
export type BoardKind = z.infer<typeof boardKindSchema>;
export type BoardSwimlanes = z.infer<typeof boardSwimlanesSchema>;
export type CreateBoard = z.infer<typeof createBoardSchema>;
export type UpdateBoard = z.infer<typeof updateBoardSchema>;
export type BoardFilters = z.output<typeof boardFiltersSchema>;
export type BoardCardsQuery = z.output<typeof boardCardsSchema>;
export type BoardMove = z.infer<typeof boardMoveSchema>;
const boardCardSchema = z.object({
  id: idSchema, key: z.string(), title: z.string(), statusId: idSchema, typeName: z.string(),
  priorityName: z.string(), priorityId: idSchema.optional(), typeId: idSchema.optional(),
  projectId: idSchema.optional(), projectName: z.string().optional(),
  laneId: boardLaneIdSchema.optional(), color: boardColorSchema.optional(),
  fields: z.array(boardCardFieldSchema).optional(), cover: boardCoverSchema.optional(),
  statusCategory: z.enum(['todo', 'in_progress', 'done']),
  columnId: idSchema.nullable(), sprintId: idSchema.nullable(), storyPoints: storyPointsSchema,
  estimate: taskcupNumber().nullable().optional(), rank: z.string(), labels: z.array(z.string()),
  assigneeId: idSchema.nullable(), assigneeName: z.string().nullable(),
  epicId: idSchema.nullable(), epicName: z.string().nullable(), updatedAt: z.string(),
  parentId: idSchema.nullable().optional(), parentKey: z.string().nullable().optional(),
  timeTracking: worklogFieldsSchema.optional(), flagged: z.boolean().optional(),
  epicColor: z.string().nullable().optional(), columnEnteredAt: z.string().nullable().optional(),
});
export const boardIssueSchema = boardCardSchema.extend({subtasks: z.array(boardCardSchema).optional()});
export const boardOverviewSchema = z.object({
  activeSprintId: idSchema.nullable(), activeSprintIds: z.array(idSchema).optional(),
  columns: z.array(z.object({
    columnId: idSchema, count: taskcupNumber().int(), points: taskcupNumber(), estimate: taskcupNumber().optional(),
    wipCount: taskcupNumber().int(), overLimit: z.boolean(),
  })),
  backlog: z.array(z.object({sprintId: idSchema.nullable(), count: taskcupNumber().int(), points: taskcupNumber(), estimate: taskcupNumber().optional()})),
});
export type BoardEpicAssignment = z.infer<typeof boardEpicAssignmentSchema>;

export type BoardSummary = {id: string; name: string; kind: BoardKind; projectId?: string | null; location?: BoardLocation | null};
export type BoardColumn = {
  id: string; name: string; statusIds: string[]; wipLimit: number | null; wipMinimum?: number | null; backlog: boolean;
};
export type BoardQuickFilter = {id: string; name: string; q: string};
export type Board = BoardSummary & {
  filterId?: string | null;
  filterMissing?: boolean;
  canManage?: boolean;
  canCreateStatus?: boolean;
  businessCategoryGrouping?: true;
  parallelSprints?: boolean;
  administrators?: {id: string; name: string; kind: 'user' | 'group'}[];
  administratorIds?: string[];
  administratorGroupIds?: string[];
  projectId: string | null; version: number; swimlanes: BoardSwimlanes; columns: BoardColumn[];
  hideDoneAfterDays?: number | null;
  presentation?: BoardPresentation;
  statuses: (IssueStatus & {projectId?: string})[]; unmappedStatuses: (IssueStatus & {projectId?: string})[];
  quickFilters: BoardQuickFilter[];
};
export const boardSummarySchema = z.object({
  id: idSchema, name: nameSchema, kind: boardKindSchema,
  projectId: idSchema.nullable().optional(), location: boardLocationSchema.nullable().optional(),
});
const boardStatusSchema = z.object({
  id: idSchema, name: nameSchema, position: taskcupNumber().int(), isDefault: z.boolean(),
  category: z.enum(['todo', 'in_progress', 'done']), projectId: idSchema.optional(),
});
export const boardDetailsSchema = boardSummarySchema.extend({
  projectId: idSchema.nullable(), version: boardVersionSchema, swimlanes: boardSwimlanesSchema,
  presentation: boardPresentationSchema.optional(),
  hideDoneAfterDays: taskcupNumber().int().min(1).max(3650).nullable().optional(),
  filterId: idSchema.nullable().optional(), filterMissing: z.boolean().optional(), canManage: z.boolean().optional(), canCreateStatus: z.boolean().optional(),
  businessCategoryGrouping: z.literal(true).optional(),
  parallelSprints: z.boolean().optional(), administratorIds: z.array(idSchema).optional(),
  administratorGroupIds: z.array(idSchema).optional(),
  administrators: z.array(boardCandidateSchema.extend({kind: z.enum(['user', 'group'])})).optional(),
  columns: z.array(columnSchema.extend({id: idSchema})),
  statuses: z.array(boardStatusSchema), unmappedStatuses: z.array(boardStatusSchema),
  quickFilters: z.array(quickFilterSchema.extend({id: idSchema})),
});

export type BoardIssue = z.infer<typeof boardCardSchema> & {subtasks?: BoardIssue[]};
export type BoardEpic = {
  id: string; key: string; title: string; done: number; total: number;
  epicName?: string; epicColor?: string; epicStatus?: IssueStatus['category'];
};
export type BoardOverview = z.infer<typeof boardOverviewSchema>;
export type BoardMoveResult =
  | {kind: 'moved'; items: BoardIssue[]}
  | {kind: 'chooseTransition'; statuses: IssueStatus[]};
