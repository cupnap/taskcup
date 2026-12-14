import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';

export const grants = {
  'api-limits.inspect': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin'},
  'api-limits.manage': {scope:'global',sysadmin:true,pluginDenied:true,tokenScope:'system:admin',audit:true},
} as const;

export const events = {
  'api-limits.changed':z.object({version:taskcupNumber().int().positive()}),
};

export const publicEvents = ['api-limits.changed'] as const;
