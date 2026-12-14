import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'notification.admin': { audit:true, tokenScope: 'system:admin',scope: 'global', sysadmin: true},
  'notification.manage': { audit:true, tokenScope: 'project:admin',scope: 'project', roles: ['admin'], sysadmin: true},
  'notification.use': {pluginDenied:true, tokenScope: 'read',scope: 'global', authenticated: true},
  // Existing workflow transitions may still reference this permission in their conditions.
  'notification.event.emit': {audit:true, pluginDenied:true, tokenScope:'write', scope:'project', extensionRule:true,
    roles:['admin', 'member'], sysadmin:true},
} as const;

export const events = {
  'notification.changed': z.object({userIds: z.array(idSchema),issueId:idSchema.optional()}),
  'notification.scheme.changed': z.object({schemeId:idSchema, projectId:idSchema.optional(), operation:z.enum(['copied','updated','assigned','customized'])}),
  'notification.event.changed': z.object({eventId:idSchema, operation:z.enum(['created','updated','archived','restored'])}),
  'notification.event.emitted': z.object({projectId:idSchema, issueId:idSchema, actorId:idSchema, eventId:idSchema}),
};
export const publicEvents = ['notification.scheme.changed', 'notification.event.changed', 'notification.event.emitted'] as const;
