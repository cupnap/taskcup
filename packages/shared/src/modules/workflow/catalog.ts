import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
import {workflowEventNameSchema} from './event-name';
export const grants = {
  'workflow.admin': {audit: true, tokenScope: 'system:admin', scope: 'global', sysadmin: true},
  'workflow.manage': { audit:true, tokenScope: 'project:admin',scope: 'project', roles: ['admin'], sysadmin: true},
  'workflow.rule.skip': {scope: 'global', sysadmin: true, sessionOnly: 'Only the server records a skipped workflow rule', audit: true},
  'workflow.approval.vote': {tokenScope: 'write', scope: 'project', extensionRule: true, roles: ['admin','member','viewer'], sysadmin: true},
} as const;
const transitionEffect = z.object({projectId: idSchema, issueId: idSchema, actorId: idSchema});
export const events = {
  'workflow.transition.event': transitionEffect.extend({names: workflowEventNameSchema.array().min(1).max(32)}),
  'workflow.transition.webhook': transitionEffect.extend({subscriptionId: idSchema, scope: z.enum(['project', 'system'])}),
  'workflow.shared.changed': z.object({
    schemeId: idSchema,
    operation: z.enum(['created', 'updated', 'deleted', 'published', 'attached', 'detached']),
    projectIds: z.array(idSchema).optional(),
    version: taskcupNumber().int().positive().optional(),
  }),
  'workflow.published': z.object({
    projectId: idSchema,
    version: taskcupNumber().int(),
  }),
  'workflow.approval.required': z.object({projectId: idSchema, issueId: idSchema, actorId: idSchema, approvalId: idSchema}),
  'workflow.approval.completed': z.object({
    projectId: idSchema, issueId: idSchema, actorId: idSchema, approvalId: idSchema,
    state: z.enum(['approved','declined','cancelled']),
  }),
  'workflow.approval.reconciled': z.object({projectId: idSchema, readyRoundId: idSchema.optional()}),
};

export const publicEvents = [
  'workflow.shared.changed', 'workflow.published', 'workflow.transition.event', 'workflow.approval.required', 'workflow.approval.completed',
] as const satisfies readonly (keyof typeof events)[];

export const projectFanoutEvents = ['workflow.shared.changed'] as const satisfies readonly (typeof publicEvents)[number][];
