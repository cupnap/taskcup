import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

const sessionOnly = 'Device subscriptions require a signed-in browser session';
export const grants = {
  'push.view': {scope:'global',authenticated:true,pluginDenied:true,sessionOnly},
  'push.manage': {scope:'global',authenticated:true,pluginDenied:true,sessionOnly,audit:true},
  'push.admin': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin',audit:true},
} as const;

export const events = {
  'push.device.changed': z.object({id:idSchema,userId:idSchema,operation:z.enum(['registered','updated','removed'])}),
  'push.policy.changed': z.object({version:taskcupNumber().int().positive()}),
};

export const publicEvents = ['push.policy.changed'] as const;
