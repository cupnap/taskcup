import {z} from 'zod';
import {idSchema} from '../../common';
import {componentOperationSchema} from './schemas';

export const grants = {
  'components.view': {scope: 'project', roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'read'},
  'components.manage': {scope: 'project', roles: ['admin'], sysadmin: true, tokenScope: 'project:admin', additionalTokenScopes: ['project:components'], audit: true},
} as const;

export const events = {
  'components.changed': z.object({
    actorId: idSchema, projectId: idSchema, componentId: idSchema.optional(), targetId: idSchema.optional(),
    operation: componentOperationSchema,
  }),
};

export const publicEvents = ['components.changed'] as const satisfies readonly (keyof typeof events)[];
