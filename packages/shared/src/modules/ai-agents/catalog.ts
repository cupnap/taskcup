import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'ai-agents.browse': {scope: 'project', roles: ['admin', 'member', 'viewer'], tokenScope: 'read', pluginDenied: true},
  'ai-agents.manage': {scope: 'project', roles: ['admin'], tokenScope: 'project:admin', audit: true, pluginDenied: true},
  'ai-agents.start': {scope: 'project', roles: ['admin', 'member'], tokenScope: 'write', audit: true, pluginDenied: true},
  'ai-agents.sessions': {scope: 'global', authenticated: true, tokenScope: 'read', audit: true, pluginDenied: true},
} as const;

export const events = {
  'ai-agents.profile.changed': z.object({
    projectId: idSchema, id: idSchema, operation: z.enum(['create', 'update', 'delete']),
  }),
  // Session transcripts and state are private. Only the issue-level collaboration is published.
  'ai-agents.session.started': z.object({projectId: idSchema, issueId: idSchema}),
};
export const publicEvents = ['ai-agents.profile.changed', 'ai-agents.session.started'] as const;
