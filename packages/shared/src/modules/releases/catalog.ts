import { z } from 'zod';
import { idSchema } from '../../common';
import { releaseOperationSchema } from './schemas';

export const grants = {
  'releases.manage': {tokenScope: 'project:admin', additionalTokenScopes: ['project:releases'], scope: 'project', roles: ['admin'], audit: true},
  'releases.approve': {tokenScope: 'write', scope: 'project', roles: ['admin', 'member', 'viewer'], audit: true},
} as const;

export const events = {
  'releases.changed': z.object({
    projectId: idSchema, versionId: idSchema, actorId: idSchema,
    operation: releaseOperationSchema, requestedApproverIds: z.array(idSchema).max(100).optional(),
  }),
  'releases.assignments.changed': z.object({projectId: idSchema, actorId: idSchema, versionId: idSchema.nullable()}),
};

export const publicEvents = ['releases.changed', 'releases.assignments.changed'] as const;
