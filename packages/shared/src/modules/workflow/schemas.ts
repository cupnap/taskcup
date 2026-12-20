import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck} from '../../validation';
import {idSchema, nameSchema} from '../../common';
import {actions} from '../../access';
import {pluginProcessRefSchema} from '../plugins/process-extensions';
import {issueConstantTranslationsSchema} from '../issue-config/schemas';

import {
  workflowConditionSchema, workflowCoreFields, workflowPostFunctionSchema,
  workflowPropertiesSchema, workflowTransitionPropertyActions, workflowValidatorSchema,
} from './rules';
export * from './rules';

const displayName = nameSchema.regex(/^[^\p{Cs}\r\n]*$/u);
const id = taskcupPipeline(idSchema.transform((value) => value.toLowerCase()));
const field = taskcupUnion([z.enum(workflowCoreFields), id]);
const legacyResolution = z.enum(['done', 'wont_do', 'duplicate', 'cannot_reproduce']);
export const workflowPluginRuleSchema=pluginProcessRefSchema.extend({onUnavailable:z.enum(['deny','skip']).optional()}).strict();
export type WorkflowPluginRule=z.infer<typeof workflowPluginRuleSchema>;
const pluginRules = z.array(workflowPluginRuleSchema).max(4)
  .refine(values=>new Set(values.map(value=>value.pluginKey+'/'+value.moduleKey)).size===values.length);
export const workflowResolutionSchema = taskcupUnion([id, legacyResolution, z.literal('default')]);
const status = z
  .object({
    id,
    name: displayName,
    displayName: displayName.optional(),
    category: z.enum(['todo', 'in_progress', 'done']),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    translations: issueConstantTranslationsSchema.optional(),
    properties: workflowPropertiesSchema.optional(),
  })
  .strict();
const edge = z
  .object({
    from: id.nullable(),
    to: id,
    name: displayName,
    permission: z.enum(actions as [(typeof actions)[number], ...(typeof actions)[number][]]).optional(),
    onlyAssignee: z.boolean().optional(),
    onlyAuthor: z.boolean().optional(),
    requiredFields: z.array(field).max(64).optional(),
    screenFields: z.array(field).max(64).optional(),
    screenId: id.optional(),
    subtasksDone: z.boolean().optional(),
    assignment: z.enum(['current', 'clear']).optional(),
    resolution: workflowResolutionSchema.optional(),
    notificationEventId: id.optional(),
    conditionMode: z.enum(['all', 'any']).optional(),
    conditions: workflowConditionSchema.array().max(32).optional(),
    validators: workflowValidatorSchema.array().max(32).optional(),
    postFunctions: workflowPostFunctionSchema.array().max(32).optional(),
    properties: workflowPropertiesSchema.optional(),
    pluginConditions: pluginRules.optional(),
    pluginValidators: pluginRules.optional(),
    pluginPostFunctions: pluginRules.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [index, rule] of (value.postFunctions ?? []).entries()) {
      if (rule.kind === 'assign' && (rule.source === 'field') !== !!rule.field)
        ctx.addIssue({code: 'custom', path: ['postFunctions', index, 'field'], message: 'Select a field for field assignment'});
    }
    if (value.properties?.permissions?.some(({action}) => !workflowTransitionPropertyActions.includes(action)))
      ctx.addIssue({code: 'custom', path: ['properties', 'permissions'], message: 'This permission does not apply to transitions'});
    if (value.screenId && value.screenFields?.length)
      ctx.addIssue({code: 'custom', path: ['screenFields'], message: 'Choose a reusable screen or inline fields'});
  });
const uniqueApprovers = (ids: string[]) => new Set(ids).size === ids.length;
const duplicateApprover = 'Choose each approver once';
export const maxApprovalPeople = 5_000;
const approvers = z.array(id).max(100).refine(uniqueApprovers, duplicateApprover);
export const workflowApprovalStepSchema = z.object({
  statusId: id,
  name: displayName,
  approverIds: approvers,
  source: z.discriminatedUnion('kind', [
    z.object({kind: z.literal('field'), fieldId: id}).strict(),
    z.object({kind: z.literal('groups'), groupIds: z.array(id).min(1).max(100)
      .refine(ids => new Set(ids).size === ids.length)}).strict(),
  ]).optional(),
  requiredApprovals: taskcupNumber().int().min(1).max(100).optional(),
  exclude: z.array(taskcupUnion([z.enum(['authorId','assigneeId']), id])).max(100)
    .refine(ids => new Set(ids).size === ids.length).optional(),
  approvedStatusId: id,
  declinedStatusId: id,
}).strict();
export const workflowApprovalDecisionSchema = z.enum(['approve','decline']);
export const workflowApprovalStateSchema = z.enum(['pending','approved','declined','cancelled']);
export const workflowApprovalVoteSchema = z.object({decision: workflowApprovalDecisionSchema}).strict();
export const workflowApprovalPeopleSchema = z.object({
  version: taskcupNumber().int().positive().max(2147483647),
  approverIds: z.array(id).max(maxApprovalPeople).refine(uniqueApprovers, duplicateApprover),
}).strict();
const approvalPatchIds = z.array(id).max(maxApprovalPeople).refine(uniqueApprovers, duplicateApprover);
export const workflowApprovalPeoplePatchSchema = z.object({
  version: workflowApprovalPeopleSchema.shape.version,
  add: approvalPatchIds.optional(),
  remove: approvalPatchIds.optional(),
  removeExcept: approvalPatchIds.optional(),
}).strict().refine(value => !(value.remove && value.removeExcept), 'Choose one way to remove approvers');
export const workflowApprovalParticipantSchema = z.object({
  id, name: z.string(), decision: workflowApprovalDecisionSchema.nullable(), decidedAt: z.string().check(dateTimeCheck).nullable(),
});
export const workflowApprovalRoundSchema = z.object({
  id, issueId: id, key: z.string(), title: z.string(), name: displayName,
  state: workflowApprovalStateSchema, version: taskcupNumber().int().positive(),
  requestedAt: z.string().check(dateTimeCheck), completedAt: z.string().check(dateTimeCheck).nullable(),
  approvals: z.array(workflowApprovalParticipantSchema),
  approvalsCursor: z.string().nullable().optional(),
  approvedCount: taskcupNumber().int().nonnegative().optional(),
  canVote: z.boolean(), canManage: z.boolean(),
  approverLimitExceeded: z.boolean().optional(),
  needsApprovers: z.boolean().optional(),
  // Fields the source closed that choose the approvers. Only an administrator of the project sees their names.
  closedFields: z.array(z.string()).optional(),
  requiredApprovals: taskcupNumber().int().positive().nullable().optional(),
  requiredPerGroup: z.boolean().optional(),
});
export type WorkflowApprovalStep = z.infer<typeof workflowApprovalStepSchema>;
export type WorkflowApprovalRound = z.infer<typeof workflowApprovalRoundSchema>;
export type WorkflowApprovalParticipant = z.infer<typeof workflowApprovalParticipantSchema>;
export type WorkflowApprovalDecision = z.infer<typeof workflowApprovalDecisionSchema>;
export type WorkflowApprovalPeople = z.infer<typeof workflowApprovalPeopleSchema>;
export type WorkflowApprovalPeoplePatch = z.infer<typeof workflowApprovalPeoplePatchSchema>;
const flow = z
  .object({
    id,
    name: displayName,
    displayName: displayName.optional(),
    typeIds: z.array(id).max(100),
    initialStatusId: id,
    statusIds: z.array(id).min(1).max(100),
    transitions: z.array(edge).max(500),
    approvals: z.array(workflowApprovalStepSchema).max(100).optional(),
  })
  .strict();
export const workflowSchemeSchema = z
  .object({
    statuses: z.array(status).min(1).max(100),
    workflows: z.array(flow).min(1).max(100),
  })
  .strict()
  .superRefine((scheme, ctx) => {
    const invalid = (message: string) => ctx.addIssue({code: 'custom', message});
    const unique = (values: string[]) => values.length === new Set(values).size;
    if (
      !unique(scheme.statuses.map((s) => s.id)) ||
      !unique(scheme.statuses.map((s) => s.name)) ||
      !unique(scheme.workflows.map((w) => w.id)) ||
      !unique(scheme.workflows.flatMap((w) => w.typeIds)) ||
      scheme.workflows.filter((w) => !w.typeIds.length).length !== 1
    )
      invalid('Provide one default workflow and unique statuses and type assignments');
    const known = new Set(scheme.statuses.map((s) => s.id));
    for (const w of scheme.workflows) {
      const members = new Set(w.statusIds);
      if (!unique(w.statusIds) || !members.has(w.initialStatusId) || w.statusIds.some((s) => !known.has(s)))
        invalid('Workflow status or initial status is invalid');
      const routes = new Set<string>();
      for (const e of w.transitions) {
        if (!members.has(e.to) || (e.from !== null && !members.has(e.from)) || e.from === e.to)
          invalid('Transition references an invalid status');
        for (const rule of [...(e.conditions ?? []), ...(e.validators ?? [])]) {
          const referenced = rule.kind === 'previous-status' ? [rule.statusId]
            : rule.kind === 'subtasks-in-status' ? rule.statusIds : [];
          if (referenced.some(id => !known.has(id))) invalid('Rule references an unknown status');
        }
        for (const source of e.from === null ? w.statusIds : [e.from]) {
          if (source === e.to) continue;
          const route = source + '/' + e.to;
          if (routes.has(route)) invalid('Ambiguous transitions between statuses');
          routes.add(route);
        }
      }
      if (!unique((w.approvals ?? []).map(step => step.statusId)))
        invalid('Configure one approval step per workflow status');
      if (!unique((w.approvals ?? []).map(step => step.name.toLowerCase())))
        invalid('Use a distinct name for each approval step');
      for (const step of w.approvals ?? []) {
        if (!members.has(step.statusId) || !unique([step.statusId, step.approvedStatusId, step.declinedStatusId]))
          invalid('Approval outcomes must lead to two different statuses');
        for (const target of [step.approvedStatusId, step.declinedStatusId]) {
          const outcome = w.transitions.find(e => e.to === target && (e.from === null || e.from === step.statusId));
          if (!outcome || outcome.screenId || outcome.screenFields?.length || outcome.requiredFields?.length ||
              outcome.permission || outcome.onlyAssignee || outcome.onlyAuthor || outcome.subtasksDone)
            invalid('Approval outcomes require transitions without screens or conditions');
        }
      }
    }
  });
export const workflowDraftSchema = z
  .object({version: taskcupNumber().int().positive(), scheme: workflowSchemeSchema})
  .strict();
export const workflowPublishSchema = z
  .object({
    version: taskcupNumber().int().positive(),
    moves: taskcupRecord(id, id).default({}),
    typeMoves: taskcupRecord(id, taskcupRecord(id, id)).default({}),
  })
  .strict();
export type WorkflowScheme = z.infer<typeof workflowSchemeSchema>;
export type WorkflowEdge = z.infer<typeof edge>;
export const workflowStateSchema = z.object({
  version: taskcupNumber().int().positive(), live: workflowSchemeSchema, draft: workflowSchemeSchema.nullable(),
}).strict();
export type WorkflowState = z.infer<typeof workflowStateSchema>;

const schemeVersionSchema = taskcupNumber().int().positive().max(2147483647);
const schemeDescriptionSchema = z.string().trim().max(2000).regex(/^[^\0\p{Cs}]*$/u);
const sharedWorkflowMetadata = z.object({name: displayName, description: schemeDescriptionSchema}).strict();
export const sharedWorkflowCreateSchema = sharedWorkflowMetadata.extend({scheme: workflowSchemeSchema});
export const sharedWorkflowRenameSchema = sharedWorkflowMetadata.extend({version: schemeVersionSchema});
export const sharedWorkflowPublishSchema = workflowPublishSchema.extend({version: schemeVersionSchema});
export const sharedWorkflowAttachSchema = z.object({
  schemeId: id.nullable(),
  moves: taskcupRecord(id, id).default({}),
  typeMoves: taskcupRecord(id, taskcupRecord(id, id)).default({}),
}).strict();
const workflowReference = z.object({id, name: displayName}).strict();
export const sharedWorkflowExportSchema = sharedWorkflowMetadata.extend({
  format: z.literal('taskcup-workflow'),
  version: z.literal(1),
  scheme: workflowSchemeSchema,
  references: z.object({
    types: workflowReference.array().max(10000),
    fields: workflowReference.extend({kind: z.string().max(40)}).array().max(10000),
    resolutions: workflowReference.array().max(10000),
    screens: workflowReference.array().max(10000).optional(),
  }).strict().optional(),
});
export const sharedWorkflowSummarySchema = sharedWorkflowMetadata.extend({
  id, version: schemeVersionSchema, projectCount: taskcupNumber().int().nonnegative(), migrationId: id.nullable(),
});
export const sharedWorkflowStateSchema = sharedWorkflowSummarySchema.extend({
  live: workflowSchemeSchema, draft: workflowSchemeSchema.nullable(),
});
export const sharedWorkflowAssociationSchema = z.object({
  mode: z.enum(['company-managed','team-managed']),
  schemeId: id.nullable(),
  name: z.string().nullable(),
  migrationId: id.nullable(),
}).strict();
export const sharedWorkflowMigrationSchema = z.object({
  id, state: z.enum(['queued', 'running', 'completed', 'failed']),
  processed: taskcupNumber().int().nonnegative(), errorCode: z.string().nullable(),
}).strict();
export const sharedWorkflowQueuedSchema = z.object({id, migrationId: id.nullable(), projectId: id.optional()}).strict();
export type SharedWorkflowState = z.infer<typeof sharedWorkflowStateSchema>;
export type SharedWorkflowSummary = z.infer<typeof sharedWorkflowSummarySchema>;
export type SharedWorkflowAssociation = z.infer<typeof sharedWorkflowAssociationSchema>;
export type SharedWorkflowMigration = z.infer<typeof sharedWorkflowMigrationSchema>;
export const sharedWorkflowImpactSchema = z.object({
  requirements: z.array(z.object({
    projectId: id, typeId: id, typeName: z.string(), statusId: id, statusName: z.string(),
    options: z.array(z.object({id, name: z.string()})),
  })),
}).strict();
export type SharedWorkflowImpact = z.infer<typeof sharedWorkflowImpactSchema>;

export type SharedWorkflowExport = z.infer<typeof sharedWorkflowExportSchema>;
