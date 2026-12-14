import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'permission-directory.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true, pluginDenied: true},
  'permission-directory.groups.delegate': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', audit: true, pluginDenied: true},
  'permission-directory.people.browse': {scope: 'global', sysadmin: true, tokenScope: 'read', pluginDenied: true},
  'permission-directory.shared.create': {scope: 'global', sysadmin: true, tokenScope: 'write'},
  'permission-directory.bulk.change': {scope: 'global', sysadmin: true, tokenScope: 'write'},
  'permission-directory.subscriptions.manage': {scope: 'global', sysadmin: true, tokenScope: 'write'},
  'permission-directory.users.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', directoryToken: true, audit: true, pluginDenied: true},
  'permission-directory.product.admin': {scope: 'global', sysadmin: true, tokenScope: 'system:admin', directoryToken: true, audit: true, pluginDenied: true},
} as const;

export const events = {
  'permission-directory.changed': z.object({
    id: idSchema.optional(),
    kind: z.enum(['role', 'group', 'global-grant', 'product-access', 'group-administrators']),
    operation: z.enum(['created', 'updated', 'deleted']),
  }),
  'permission-directory.membership.changed': z.object({groupId: idSchema, userId: idSchema}),
};
export const publicEvents = ['permission-directory.changed'] as const;
