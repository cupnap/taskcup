import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
import {auditAreaSchema,auditOutcomeSchema} from './schemas';

export const grants = {
  'audit.view': {scope:'global', sysadmin:true, tokenScope:'system:admin',pluginDenied:true},
  'audit.manage': {scope:'global', sysadmin:true, tokenScope:'system:admin',pluginDenied:true,audit:true},
} as const;
export const events = {
  'audit.entry.recorded':z.object({id:idSchema,area:auditAreaSchema,action:z.string(),outcome:auditOutcomeSchema}).strict(),
  'audit.settings.changed':z.object({version:taskcupNumber().int().positive()}).strict(),
};
export const publicEvents = ['audit.entry.recorded','audit.settings.changed'] as const;
