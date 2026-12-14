import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {idSchema} from '../../common';

const administrator = {scope:'project', roles:['admin'], tokenScope:'write', audit:true} as const;

const edit = {scope:'project', roles:['admin','member'], tokenScope:'write'} as const;

export const grants = {
  'issue-ops.move': {...edit,audit:true},
  'issue-ops.clone': edit,
  'issue-ops.split': edit,
  'issue-ops.linked-create': edit,
  'issue-ops.share': {...edit,audit:true},
  'issue-ops.archive': administrator,
  'issue-ops.restore': administrator,
  'issue-ops.trash.purge': administrator,
  'issue-ops.trash.view': {scope:'project', roles:['admin'], tokenScope:'read'},
  'issue-ops.templates.manage': {...administrator, tokenScope:'project:admin'},
} as const;

const scoped = z.object({projectId:idSchema, actorId:idSchema});
const issue = scoped.extend({issueId:idSchema});

export const events = {
  'issue-ops.archived': issue,
  'issue-ops.moved': issue,
  'issue-ops.cloned': issue,
  'issue-ops.split': issue,
  'issue-ops.share.requested': z.object({deliveryIds:z.array(idSchema).min(1).max(20)}),
  'issue-ops.bulk.created': scoped.extend({
    issueIds:z.array(idSchema).min(1).max(50),
    mentions:taskcupRecord(idSchema,z.array(idSchema)).optional(),
    approvals:taskcupRecord(idSchema,idSchema).optional(),
  }),
  'issue-ops.bulk.archived': scoped.extend({jobId:idSchema}),
  'issue-ops.trash.purged': z.object({batchId:idSchema}),
  'issue-ops.restored': issue.extend({from: z.enum(['archive','trash'])}),
  'issue-ops.template.changed': scoped.extend({typeId:idSchema}),
};

export const publicEvents = [
  'issue-ops.bulk.archived', 'issue-ops.bulk.created', 'issue-ops.moved', 'issue-ops.cloned', 'issue-ops.split',
  'issue-ops.archived', 'issue-ops.restored', 'issue-ops.template.changed',
] as const satisfies readonly (keyof typeof events)[];
