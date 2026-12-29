import {z} from 'zod';
import {idSchema} from '../../common';
import {issueConfigKindSchema} from './schemas';

export const grants = {
  'issue-config.manage': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
  'issue-config.project.assign': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
  'issue-config.project.manage': {scope: 'project', roles: ['admin'], sysadmin: true, tokenScope: 'project:admin', additionalTokenScopes: ['project:fields'], audit: true},
} as const;

export const events = {
  'issue-config.catalogue.changed': z.object({
    actorId: idSchema, configurationId: idSchema, kind: issueConfigKindSchema,
    operation: z.enum(['created', 'updated', 'deleted']),
    projectIds: z.array(idSchema).optional(),
  }),
  'issue-config.project.changed': z.object({
    actorId: idSchema, projectId: idSchema, typeSchemeId: idSchema.optional(), prioritySchemeId: idSchema.optional(),
  }),
};

export const publicEvents = ['issue-config.catalogue.changed', 'issue-config.project.changed'] as const satisfies readonly (keyof typeof events)[];
