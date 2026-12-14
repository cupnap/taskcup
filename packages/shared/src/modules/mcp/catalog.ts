import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
export const grants={
  'mcp.connect':{scope:'global',authenticated:true,tokenScope:'read',pluginDenied:true},
  'mcp.manage':{scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
} as const;
export const events={'mcp.settings.changed':z.object({version:taskcupNumber().int().positive()})};
export const publicEvents=['mcp.settings.changed'] as const;
