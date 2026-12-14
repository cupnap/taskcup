import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {actions} from '../../access';
import {idSchema} from '../../common';
import {workflowEventNameSchema} from './event-name';
export {workflowEventNameSchema} from './event-name';

const id = taskcupPipeline(idSchema.transform(value => value.toLowerCase()));
const action = z.enum(actions as [(typeof actions)[number], ...(typeof actions)[number][]]);
export const workflowCoreFields = [
  'title', 'description', 'priorityId', 'resolutionId', 'assigneeId', 'dueDate', 'labels',
] as const;
export const workflowRuleExtensionFields = [
  'components', 'fixVersions', 'affectedVersions', 'storyPoints', 'startDate', 'environment',
  'epicName', 'epicColor', 'epicStatus',
] as const;
export const workflowReadOnlyRuleFields = ['authorId', 'createdAt', 'updatedAt', 'resolvedAt'] as const;
const writableField = taskcupUnion([z.enum([...workflowCoreFields, ...workflowRuleExtensionFields]), id]);
export const workflowRuleFieldSchema = taskcupUnion([writableField, z.enum(workflowReadOnlyRuleFields)]);
const text = z.string().max(20000).regex(/^[^\0\p{Cs}]*$/u);
const value = taskcupUnion([text, taskcupNumber().finite(), z.boolean(), z.array(text.max(255)).max(300)]).nullable();

export const workflowPrincipalSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('user'), id}).strict(),
  z.object({kind: z.literal('group'), id}).strict(),
  z.object({kind: z.literal('role'), id: taskcupUnion([z.enum(['admin', 'member', 'viewer']), id])}).strict(),
  z.object({kind: z.literal('author')}).strict(),
  z.object({kind: z.literal('assignee')}).strict(),
  z.object({kind: z.literal('lead')}).strict(),
]);

const previousStatus = z.object({
  kind: z.literal('previous-status'), statusId: id, mostRecent: z.boolean().optional(),
}).strict();
export const workflowConditionSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('principal'), principal: workflowPrincipalSchema}).strict(),
  z.object({kind: z.literal('field-value'), field: workflowRuleFieldSchema, value, negate: z.boolean().optional()}).strict(),
  previousStatus,
  z.object({kind: z.literal('subtasks-in-status'), statusIds: z.array(id).min(1).max(100)}).strict(),
  z.object({kind: z.literal('hidden')}).strict(),
]);
export const workflowDateOperators = ['before', 'on-or-before', 'equal', 'on-or-after', 'after'] as const;
export const workflowValidatorSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('regex'), field: workflowRuleFieldSchema, pattern: text.min(1).max(256)}).strict(),
  z.object({
    kind: z.literal('date-compare'), field: workflowRuleFieldSchema, operator: z.enum(workflowDateOperators),
    target: z.discriminatedUnion('kind', [
      z.object({kind: z.literal('field'), field: workflowRuleFieldSchema}).strict(),
      z.object({kind: z.literal('today')}).strict(),
      z.object({kind: z.literal('date'), value: z.string().date().refine(date => !date.startsWith('0000'))}).strict(),
    ]),
  }).strict(),
  z.object({kind: z.literal('user-permission'), field: workflowRuleFieldSchema, action}).strict(),
  z.object({kind: z.literal('field-changed'), field: workflowRuleFieldSchema}).strict(),
  previousStatus,
  z.object({kind: z.literal('children-done')}).strict(),
]);
export const workflowPostFunctionSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('set-field'), field: writableField, value}).strict(),
  z.object({kind: z.literal('copy-field'), field: writableField, source: workflowRuleFieldSchema}).strict(),
  z.object({kind: z.literal('clear-field'), field: writableField}).strict(),
  z.object({
    kind: z.literal('assign'), source: z.enum(['current', 'author', 'lead', 'field', 'clear']),
    field: workflowRuleFieldSchema.optional(),
  }).strict(),
  z.object({kind: z.literal('security-level'), levelId: id.nullable()}).strict(),
  z.object({kind: z.literal('event'), name: workflowEventNameSchema}).strict(),
  z.object({kind: z.literal('webhook'), subscriptionId: id}).strict(),
]);
export const workflowTransitionPropertyActions: readonly (typeof actions)[number][] = [
  'issue.transition', 'issue.edit', 'issue.assign', 'permissions.security',
];
export const workflowPropertyActions: readonly (typeof actions)[number][] = [
  ...workflowTransitionPropertyActions,
  'board.rank', 'comment.edit.any', 'comment.edit.own',
  'issue.attach', 'issue.comment', 'issue.delete', 'issue-extras.watchers.manage',
  'issue-extras.flag', 'issue-extras.properties.edit', 'issue-extras.remote-links.edit',
  'issue-ops.archive', 'issue-ops.move', 'issue-ops.restore', 'issue-ops.share', 'issue-ops.trash.purge',
  'link.manage', 'worklog.add', 'worklog.delete.any', 'worklog.delete.own', 'worklog.edit.any', 'worklog.edit.own',
];
const restriction = z.object({action, allow: workflowPrincipalSchema.array().max(32)}).strict()
  .refine(entry => workflowPropertyActions.includes(entry.action), {path: ['action']});
export const workflowPropertiesSchema = z.object({
  editable: z.boolean().optional(),
  permissions: restriction.array().max(64).optional(),
}).strict().refine(({permissions}) => !permissions ||
  new Set(permissions.map(entry => entry.action)).size === permissions.length, {path: ['permissions']});

export type WorkflowPrincipal = z.infer<typeof workflowPrincipalSchema>;
export type WorkflowCondition = z.infer<typeof workflowConditionSchema>;
export type WorkflowValidator = z.infer<typeof workflowValidatorSchema>;
export type WorkflowPostFunction = z.infer<typeof workflowPostFunctionSchema>;
export type WorkflowProperties = z.infer<typeof workflowPropertiesSchema>;

export function workflowRuleFields(rule: WorkflowCondition | WorkflowValidator | WorkflowPostFunction): string[] {
  const fields = 'field' in rule && rule.field ? [rule.field] : [];
  if (rule.kind === 'copy-field') fields.push(rule.source);
  if (rule.kind === 'date-compare' && rule.target.kind === 'field') fields.push(rule.target.field);
  return fields;
}
