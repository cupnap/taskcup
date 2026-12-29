import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'timeline.manage': {scope:'project', roles:['admin'], tokenScope:'project:admin', additionalTokenScopes: ['project:reports'], audit:true},
} as const;

export const events = {
  'timeline.settings.changed': z.object({projectId:idSchema, actorId:idSchema}),
};
export const publicEvents = ['timeline.settings.changed'] as const satisfies readonly (keyof typeof events)[];
