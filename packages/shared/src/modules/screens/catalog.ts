import {z} from 'zod';
import {idSchema} from '../../common';
import {screenKindSchema} from './schemas';

export const grants = {
  'screens.manage': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
  'screens.configure': {scope: 'project', roles: ['admin'], sysadmin: true, tokenScope: 'project:admin', additionalTokenScopes: ['project:fields'], audit: true},
  'screens.pin': {scope: 'project', roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'write'},
} as const;

export const events = {
  'screens.catalogue.changed': z.object({
    actorId: idSchema, configurationId: idSchema, kind: screenKindSchema,
    operation: z.enum(['created', 'updated', 'deleted']),
  }),
  'screens.project.changed': z.object({
    actorId: idSchema, projectId: idSchema, typeId: idSchema.optional(),
    operation: z.enum(['assignment', 'layout']),
  }),
};

export const publicEvents = ['screens.catalogue.changed', 'screens.project.changed'] as const satisfies readonly (keyof typeof events)[];
