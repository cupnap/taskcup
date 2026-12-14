import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
import {aiJobErrorSchema} from './job-errors';

export const grants={
  'ai.manage':{scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'ai.use':{scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
} as const;
export const events={
  'ai.settings.changed':z.object({version:taskcupNumber().int().positive()}).strict(),
  'ai.job.queued':z.object({id:idSchema}).strict(),
  'ai.job.finished':z.object({id:idSchema,feature:z.literal('agent'),success:z.boolean(),error:aiJobErrorSchema.optional()}).strict(),
};
export const publicEvents=['ai.settings.changed'] as const;
