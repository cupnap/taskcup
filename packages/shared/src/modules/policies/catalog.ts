import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
export const grants={
  'policies.manage':{scope:'global',sysadmin:true,audit:true,pluginDenied:true,tokenScope:'system:admin'},
} as const;
export const events={
  'policies.settings.changed':z.object({version:taskcupNumber().int().positive()}),
  'policies.classification.changed':z.object({projectId:idSchema}),
  'policies.guest.changed':z.object({userId:idSchema}),
};
export const publicEvents=['policies.classification.changed','policies.settings.changed','policies.guest.changed'] as const;
