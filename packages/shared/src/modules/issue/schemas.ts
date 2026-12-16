import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {captchaSchema} from '../identity/schemas';
import { z } from 'zod';
import { idSchema, pageSchema } from '../../common';
import type { Action } from '../../access';
import {screenTabSchema} from '../screens/schemas';
import type { IssueConfigResolution } from '../issue-config/schemas';
import { plainDocumentTextSchema, richTextSchema, type RichDocument } from '../document/schemas';
import { customFieldValuesSchema } from '../customfields/schemas';
import {createProjectSchema, maxProjectKeyLength} from '../projects/schemas';
import type { IssueMention } from '../notification/mentions';

export const maxIssueKeyLength = maxProjectKeyLength + 11;
export const issueKeySchema = z.string().max(maxIssueKeyLength)
  .regex(/^[A-Za-z][A-Za-z0-9_]{1,254}-[1-9][0-9]{0,9}$/)
  .toUpperCase()
  .refine((key) => Number(key.split('-')[1]) <= 2147483647);
export const issueDescriptionSchema = plainDocumentTextSchema;
const title = z.string().trim().min(1).max(255).regex(/^[^\0\p{Cs}]*$/u);
const label = z.string().trim().min(1).max(64).regex(/^[^\0\p{Cs}]*$/u);
const date = z.string().date().refine((value) => !value.startsWith('0000'));
const issueReferenceId = taskcupPipeline(idSchema.transform((value) => value.toLowerCase()));
export const issueVersionSchema = z.string().regex(/^-?\d{1,15}\.\d{6}$/);
const issueEditExpectationSchema = z.object({
  projectId: issueReferenceId,
  version: issueVersionSchema,
}).strict().describe('Project and issue version from the read used to prepare this edit. A stale version returns 409 ISSUE_EDIT_STALE; a project change returns 409 ISSUE_MOVE_STALE.');
const fields = z.object({
  title,
  description: richTextSchema(issueDescriptionSchema),
  typeId: issueReferenceId,
  statusId: issueReferenceId,
  priorityId: issueReferenceId,
  assigneeId: issueReferenceId.nullable(),
  parentId: issueReferenceId.nullable(),
  labels: taskcupPipeline(z.array(label).max(30).transform((values) => [...new Set(values)])),
  dueDate: date.nullable(),
}).strict();

const extensions = z.object({customFields: customFieldValuesSchema.optional()}).catchall(z.unknown().meta({documentCatchall:true}))
  .refine((value) => Object.keys(value).every((key) => /^[a-z][a-zA-Z0-9_-]{0,63}$/.test(key)));
export const createIssueSchema = fields.partial().extend({
title, securityLevelId: issueReferenceId.nullable().optional(), captcha: captchaSchema.optional().describe('Required for anonymous creation. Obtain a challenge from POST /projects/{projectId}/issues/captcha.'), extensions: extensions.optional(),
});
export const updateIssueFieldsSchema = fields.partial().extend({
  expected: issueEditExpectationSchema.optional(),
  description: fields.shape.description.describe('In a visual field, a Markdown or wiki string replaces the entire field after conversion. Send a RichDocument for a structured edit. A plain field stores a string literally.').optional(),
  descriptionVersion: taskcupNumber().int().min(1).max(2147483647).describe('Required with a description edit. A stale version is rejected with 409 CONFLICT.').optional(),
  expectedAssigneeId: fields.shape.assigneeId
    .describe('Current assignee expected by an assignment update. Use null when unassigned. A different assignee is rejected with 409 CONFLICT.').optional(),
  expectedStatusId: issueReferenceId.describe('Current status when the transition was selected. If the status changed, the update fails with 409 ISSUE_STATUS_STALE.').optional(),
  resolutionId: issueReferenceId.nullable().optional(),
  securityLevelId: issueReferenceId.nullable().optional(),
  extensions: extensions
    .refine((values) => Object.keys(values).length > 0, 'Provide at least one extension field').optional(),
});
export const updateIssueSchema = updateIssueFieldsSchema.superRefine((input, ctx) => {
  if (!Object.keys(input).some(key => key !== 'expected') || ('description' in input) !== ('descriptionVersion' in input))
    ctx.addIssue({code: 'custom', path: ['descriptionVersion'], message: 'Provide a version with each description edit'});
  if (input.expectedAssigneeId !== undefined && input.assigneeId === undefined)
    ctx.addIssue({code: 'custom', path: ['assigneeId'], message: 'Provide the new assignee with an assignee comparison'});
  if (input.expectedStatusId !== undefined && input.statusId === undefined)
    ctx.addIssue({code: 'custom', path: ['expectedStatusId'], message: 'A status precondition requires a destination status'});
});

export const issueSortSchema = z.enum([
  'number', 'title', 'status', 'assignee', 'type', 'priority', 'dueDate', 'createdAt', 'updatedAt', 'resolvedAt', 'rank', 'category',
]);
export const issueSearchTextSchema = z.string().trim().max(maxIssueKeyLength).regex(/^[^\0]*$/)
  .refine(text => text.length <= 254 || issueKeySchema.safeParse(text).success ||
    createProjectSchema.shape.key.safeParse(text).success);
export const issueSearchPageSchema = pageSchema.extend({q:issueSearchTextSchema.optional()});
export const issueListGroupingSchema = z.enum([
  'sprint', 'labels', 'assignee', 'status', 'priority', 'epic', 'parent', 'type', 'component', 'version', 'affectedVersion', 'category',
]);
export const issueListGroupValueSchema = z.object({id: z.string(), name: z.string()}).strict();
export type IssueListGrouping = z.infer<typeof issueListGroupingSchema>;
export type IssueListGroupValue = z.infer<typeof issueListGroupValueSchema>;
export const issueListSchema = issueSearchPageSchema.extend({
  typeId: issueReferenceId.optional(),
  statusId: issueReferenceId.optional(),
  priorityId: issueReferenceId.optional(),
  assigneeId: taskcupUnion([idSchema, z.literal('unassigned')]).optional(),
  label: label.optional(),
  categoryId: taskcupUnion([issueReferenceId, z.literal('uncategorized')]).optional(),
  ids: taskcupPipeline(taskcupPipeline(z.string().max(3699).transform((value) => value.split(',')))
    .pipe(z.array(issueReferenceId).min(1).max(100))).optional(),
  sort: issueSortSchema.default('number'),
  direction: z.enum(['asc', 'desc']).default('desc'),
  hierarchy: z.enum(['roots', 'all']).optional(),
  parentId: issueReferenceId.optional(),
  epics: z.literal('true').optional(),
  groupBy: issueListGroupingSchema.optional().describe('Include the visible names and identifiers for this grouping on each listed issue.'),
  extensionFields: taskcupPipeline(taskcupPipeline(z.string().max(4159)
    .transform(value => value ? value.split(',') : []))
    .pipe(z.array(z.string().regex(/^[a-z][a-zA-Z0-9_-]{0,63}$/)).max(64)))
    .optional().describe('Comma-separated extension fields to include. An empty value returns core issue fields only.'),
}).refine(page => !(page.hierarchy === 'roots' && page.parentId));
export const issueRankSchema = z.object({
  issueId: issueReferenceId,
  expectedRank: z.string().regex(/^[0-9a-f]{24}$/).describe('Effective rank before the move. A stale rank returns 409 ISSUE_RANK_STALE.'),
  beforeId: issueReferenceId.optional(),
  afterId: issueReferenceId.optional(),
}).strict().refine(({issueId, beforeId, afterId}) =>
  Boolean(beforeId) !== Boolean(afterId) && issueId !== beforeId && issueId !== afterId,
);

export type NewIssue = z.infer<typeof createIssueSchema>;
export type IssuePatch = z.infer<typeof updateIssueSchema>;
export type IssuePage = z.infer<typeof issueListSchema>;
export type IssueStatusCategory = 'todo' | 'in_progress' | 'done';
type Option = {id: string; name: string; position: number};
export type IssueType = Option & {
  subtask: boolean; epic: boolean; isDefault: boolean; catalogueId?: string; icon?: string | null; description?: string;
  hierarchyLevel?: number;
};
export function issueHierarchyLevel(type: Pick<IssueType, 'hierarchyLevel' | 'subtask' | 'epic'>) {
  return type.hierarchyLevel ?? (type.subtask ? -1 : type.epic ? 1 : 0);
}
export const issuePickerSearchSchema = issueSearchPageSchema.extend({
  hierarchyLevel: taskcupPipeline(taskcupPipeline(z.string().regex(/^(?:-1|0|[1-9][0-9]?)$/).transform(Number)).pipe(taskcupNumber().max(31))).optional(),
  projectId: idSchema.optional(),
});
export type IssueStatus = Option & {category: IssueStatusCategory; color?: string; isDefault: boolean};
const issueTransitionScreenSchema = z.object({
  id: idSchema.optional(),
  name: z.string(),
  fields: z.array(z.string()),
  required: z.array(z.string()),
  tabs: z.array(screenTabSchema).optional(),
});
export const issueTransitionSchema = z.object({
  id: idSchema, name: z.string(), position: taskcupNumber().int(),
  category: z.enum(['todo', 'in_progress', 'done']), color: z.string().optional(), isDefault: z.boolean(),
  screen: issueTransitionScreenSchema.optional(),
});
export type IssueTransition = IssueStatus & {screen?: z.infer<typeof issueTransitionScreenSchema>};
export type IssuePriority = Option & {isDefault: boolean; icon?: string | null; color?: string | null; description?: string};
export type IssueResolution = Pick<IssueConfigResolution, 'id' | 'name' | 'legacyKey' | 'isDefault'>;
export type IssuePerson = {id: string; name: string; active?: boolean};
export type IssueOptions = {
  types: IssueType[];
  statuses: IssueStatus[];
  priorities: IssuePriority[];
  resolutions?: IssueConfigResolution[];
  topHierarchyLevel?: number;
};
export type IssueSummary = {
  id: string;
  key: string;
  number: number;
  projectId: string;
  title: string;
  typeId: string;
  statusId: string;
  priorityId: string;
  authorId: string;
  assigneeId: string | null;
  parentId: string | null;
  type: IssueType;
  status: IssueStatus;
  priority: IssuePriority;
  author: IssuePerson;
  assignee: IssuePerson | null;
  labels: string[];
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  extensions?: Record<string, unknown>;
};
export type Issue = IssueSummary & {
  version: string;
  archived?: boolean;
  archivedAt?: string;
  resolution?: IssueResolution | null;
  description: string;
  descriptionDocument: RichDocument;
  descriptionVersion: number;
  lostNodes?: string[];
  mentions?: IssueMention[];
  actions: Action[];
};
export const hiddenIssueCreationSchema = z.object({
  key: issueKeySchema,
  hiddenBySecurity: z.literal(true),
  message: z.string(),
}).strict();
export const issueCreationResponseSchema = taskcupUnion([
  hiddenIssueCreationSchema,
  z.object({id: idSchema, key: issueKeySchema, title}).passthrough().describe('Full issue details when the creator can view the issue'),
]);
export type IssueCreation = Issue | z.infer<typeof hiddenIssueCreationSchema>;
export type IssueSearchResult = Pick<IssueSummary, 'id' | 'key' | 'projectId' | 'title'>;
export type IssueListItem = IssueSummary & {hasChildren?: boolean; epic?: IssueSearchResult; groupValues?: IssueListGroupValue[]};
export * from './activity';
export * from './attachments';
export * from './links';
export * from './attachment-s3';
