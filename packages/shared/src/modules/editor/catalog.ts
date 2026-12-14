import { z } from 'zod';
import { idSchema } from '../../common';
import { editorFieldSchema } from './schemas';

export const grants = {
  'editor.manage': {scope: 'project', roles: ['admin'], tokenScope: 'project:admin', audit: true},
} as const;

export const events = {
  'editor.settings.changed': z.object({projectId: idSchema, fields: z.array(editorFieldSchema), actorId: idSchema.optional()}),
  'editor.templates.changed': z.object({projectId: idSchema, templateId: idSchema, actorId: idSchema.optional()}),
};

export const publicEvents = [
  'editor.settings.changed',
  'editor.templates.changed',
] as const satisfies readonly (keyof typeof events)[];
