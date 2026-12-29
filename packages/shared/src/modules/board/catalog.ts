import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'board.read': { tokenScope: 'read', scope: 'global', authenticated: true },
  'board.configure': { audit: true, tokenScope: 'project:admin', additionalTokenScopes: ['project:boards'], scope: 'global', authenticated: true },
  'board.order': { tokenScope: 'write', scope: 'global', authenticated: true },
  'board.configureSystem': { audit: true, tokenScope: 'system:admin', pluginDenied: true, scope: 'global', sysadmin: true },
  'board.view': { tokenScope: 'read',scope: 'project', roles: ['admin', 'member', 'viewer']},
  'board.manage': { audit:true, tokenScope: 'project:admin', additionalTokenScopes: ['project:boards'],scope: 'project', roles: ['admin']},
  'board.rank': { tokenScope: 'write',scope: 'project', roles: ['admin', 'member']},
} as const;

const boardScope = z.object({projectId: idSchema, boardId: idSchema, actorId: idSchema.optional()});
export const events = {
  'board.changed': boardScope,
  'board.deleted': boardScope.extend({boardFilterId: idSchema.nullable()}),
  'board.rank.rebalanced': z.object({projectId: idSchema, issueId: idSchema}),
};

export const publicEvents = ['board.changed', 'board.deleted'] as const satisfies readonly (keyof typeof events)[];
