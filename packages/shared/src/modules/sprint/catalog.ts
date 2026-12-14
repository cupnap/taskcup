import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'sprint.configure': { audit: true, tokenScope: 'write', scope: 'global', authenticated: true },
  'sprint.manage': { tokenScope: 'write',scope: 'project', roles: ['admin', 'member']},
} as const;

export const events = {
  'sprint.created': z.object({projectId: idSchema, boardId: idSchema, sprintId: idSchema, actorId: idSchema}),
  'sprint.changed': z.object({projectId: idSchema, boardId: idSchema, sprintId: idSchema, actorId: idSchema.optional()}),
  'sprint.started': z.object({projectId: idSchema, boardId: idSchema, sprintId: idSchema, actorId: idSchema}),
  'sprint.deleted': z.object({projectId: idSchema, boardId: idSchema, sprintId: idSchema, actorId: idSchema}),
  'sprint.completed': z.object({projectId: idSchema, boardId: idSchema, sprintId: idSchema, actorId: idSchema}),
};

export const publicEvents = [
  'sprint.created',
  'sprint.changed',
  'sprint.started',
  'sprint.completed',
  'sprint.deleted',
] as const satisfies readonly (keyof typeof events)[];
