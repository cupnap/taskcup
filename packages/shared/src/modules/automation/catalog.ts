import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';
export const grants = {
  'automation.admin':{scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'automation.manage':{scope:'project',roles:['admin'],sysadmin:true,tokenScope:'project:admin',audit:true},
  'automation.run':{scope:'project',roles:['admin','member'],tokenScope:'write'},
} as const;
export const events = {
  'automation.rule.changed':z.object({ruleId:idSchema,ruleIds:z.array(idSchema).min(1).max(20).optional(),
    projectId:idSchema.optional(),operation:z.enum(['create','update','delete'])}),
  'automation.run.finished':z.object({ruleId:idSchema,runId:idSchema,projectId:idSchema.optional(),issueId:idSchema.optional(),
    status:z.enum(['success','skipped','failed','limited'])}),
  'automation.limits.changed':z.object({projectId:idSchema.optional(),monthlyLimit:taskcupNumber().int().nullable(),
    inherit:z.boolean().optional(),version:taskcupNumber().int().positive()}),
  'automation.retention.changed':z.object({days:taskcupNumber().int().min(1).max(3650),version:taskcupNumber().int().positive()}),
  'automation.usage.threshold':z.object({month:z.string(),threshold:taskcupNumber().int()}),
};
export const publicEvents = ['automation.rule.changed','automation.run.finished','automation.limits.changed',
  'automation.retention.changed','automation.usage.threshold'] as const;
