import {z} from 'zod';
import {idSchema} from '../../common';
import {bulkTaskKindSchema} from './kinds';

export const grants = {
  'bulk.change': {scope:'global',authenticated:true,tokenScope:'write',audit:true,pluginDenied:true},
  'bulk.view': {scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'bulk.silent': {scope:'project',roles:['admin'],tokenScope:'write'},
} as const;

export const events = {
  'bulk.completed': z.object({
    taskId:idSchema,
    actorId:idSchema,
    kind:bulkTaskKindSchema,
    notify:z.boolean(),
    projectIds:z.array(idSchema),
  }),
};

export const publicEvents = ['bulk.completed'] as const;
export const projectFanoutEvents = ['bulk.completed'] as const;
