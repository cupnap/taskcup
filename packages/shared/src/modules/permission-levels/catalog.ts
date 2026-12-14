import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'permission-levels.admin': {audit: true, tokenScope: 'system:admin', scope: 'global', sysadmin: true},
} as const;

export const events = {
  'permission-levels.scheme.changed': z.object({
    schemeId: idSchema,
    operation: z.enum(['created', 'updated', 'deleted', 'attached', 'detached']),
    projectIds: z.array(idSchema).optional(),
  }),
};

export const publicEvents = ['permission-levels.scheme.changed'] as const;

export const projectFanoutEvents = ['permission-levels.scheme.changed'] as const satisfies readonly (typeof publicEvents)[number][];
