import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'categories.view': {scope: 'project', extensionRule: true, roles: ['admin', 'member', 'viewer'], sysadmin: true, tokenScope: 'read'},
  'categories.manage': {scope: 'project', extensionRule: true, roles: ['admin'], sysadmin: true, tokenScope: 'project:admin', audit: true},
} as const;

export const events = {
  'categories.changed': z.object({
    projectId: idSchema,
    actorId: idSchema,
    categoryId: idSchema,
    operation: z.enum(['created', 'updated', 'retired']),
  }),
};
export const publicEvents = ['categories.changed'] as const;
