import {z} from 'zod';
import {idSchema} from '../../common';

const read = {tokenScope: 'read', scope: 'project', roles: ['admin', 'member', 'viewer']} as const;
const write = {tokenScope: 'write', scope: 'project', roles: ['admin', 'member']} as const;
const participate = {tokenScope: 'write', scope: 'project', roles: ['admin', 'member', 'viewer']} as const;
export const grants = {
  'issue-extras.vote': participate,
  'issue-extras.watchers.view': read,
  'issue-extras.watchers.manage': {...write, roles: ['admin'], audit: true},
  'issue-extras.flag': write,
  'issue-extras.properties.edit': write,
  'issue-extras.remote-links.edit': write,
  'issue-extras.project-properties.edit': {...write, tokenScope: 'project:admin', roles: ['admin'], sysadmin: true, audit: true},
  'issue-extras.user-properties.edit': {tokenScope: 'write', scope: 'global', authenticated: true, pluginDenied: true, audit: true},
  'issue-extras.user-properties.manage': {tokenScope: 'system:admin', scope: 'global', sysadmin: true, audit: true},
} as const;

const issue = z.object({projectId: idSchema, issueId: idSchema});
export const events = {
  'issue-extras.vote.changed': issue,
  'issue-extras.remote-link.changed': issue.extend({linkId: idSchema, operation: z.enum(['created','updated','deleted'])}),
  'issue-extras.property.changed': issue,
  'issue-extras.project-property.changed': z.object({projectId: idSchema}),
};
export const publicEvents = [
  'issue-extras.vote.changed', 'issue-extras.remote-link.changed', 'issue-extras.property.changed', 'issue-extras.project-property.changed',
] as const satisfies readonly (keyof typeof events)[];
