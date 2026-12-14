import {z} from 'zod';
import {idSchema} from '../../common';

const worker = {tokenScope: 'write', scope: 'project', roles: ['admin', 'member']} as const;
const manager = {tokenScope: 'write', scope: 'project', roles: ['admin']} as const;

export const grants = {
  'worklog.add': worker,
  'worklog.edit.own': worker,
  'worklog.edit.any': manager,
  'worklog.delete.own': worker,
  'worklog.delete.any': manager,
  'worklog.timesheet.read': {tokenScope: 'read', scope: 'global', authenticated: true},
  'worklog.settings.read': {tokenScope: 'read', scope: 'global', authenticated: true},
  'worklog.settings.manage': {tokenScope: 'system:admin', scope: 'global', sysadmin: true, audit: true, pluginDenied: true},
} as const;

const worklogEvent = z.object({projectId: idSchema, issueId: idSchema, actorId: idSchema, worklogId: idSchema});
const publicWorklogEvent=worklogEvent.extend({audienceChanged:z.literal(true).optional()});
export const events = {
  'worklog.created': publicWorklogEvent,
  'worklog.updated': publicWorklogEvent,
  'worklog.deleted': publicWorklogEvent,
  'worklog.restricted.changed':worklogEvent.extend({operation:z.enum(['created','updated','deleted']),restriction:z.string()}),
  'worklog.recorded': worklogEvent.extend({
    fields: z.array(z.string()), operation: z.enum(['created','updated','deleted']).optional(),
    restriction: z.string().nullable().optional(),
  }),
  'worklog.settings.changed': z.object({actorId: idSchema}),
};
export const publicEvents = ['worklog.created', 'worklog.updated', 'worklog.deleted'] as const;
