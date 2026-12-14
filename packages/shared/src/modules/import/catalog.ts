import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'import.project': {scope: 'project', roles: ['admin', 'member'], sysadmin: true, tokenScope: 'write', audit: true, extensionRule: true},
  'import.system': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true},
} as const;

export const events = {
  'import.completed':z.object({
    jobId:idSchema,actorId:idSchema,projectId:idSchema.optional(),status:z.enum(['completed','cancelled','failed']),
  }),
};

export const publicEvents = ['import.completed'] as const;
