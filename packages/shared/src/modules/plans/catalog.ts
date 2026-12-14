import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'plans.view': {scope: 'global', authenticated: true, tokenScope: 'read', pluginDenied: true},
  'plans.change': {scope: 'global', authenticated: true, tokenScope: 'write', audit: true, pluginDenied: true},
} as const;

export const planOperationSchema = z.enum([
  'created', 'updated', 'deleted', 'scenarioChanged', 'draftChanged', 'committed',
  'viewChanged', 'planningChanged',
]);

export const events = {
  'plans.changed': z.object({planId: idSchema, actorId: idSchema, operation: planOperationSchema}),
};

export const publicEvents = ['plans.changed'] as const;
