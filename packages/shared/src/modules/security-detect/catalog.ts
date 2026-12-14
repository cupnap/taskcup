import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {ipSchema} from '../../validation';
import {idSchema} from '../../common';
import {detectionFactorSchema,detectionKindSchema,detectionSeveritySchema,detectionStatusSchema} from './schemas';

export const dlpRuleChangedSchema = z.object({id:idSchema,operation:z.enum(['create','update','delete'])}).strict();
export const dlpRetroscanChangedSchema = z.object({id:idSchema,state:z.enum(['queued','cancelled','completed'])}).strict();

export const grants = {
  'security-detect.view':{scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'security-detect.manage':{scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
} as const;
export const events = {
  'security-detect.sign-in':z.object({
    id:idSchema.nullable(),login:z.string().regex(/^[a-f0-9]{64}$/).nullable(),address:ipSchema.nullable(),failed:z.boolean(),
    reason:z.enum(['password','challenge','throttled']).nullable(),
    browser:z.string().max(32).nullable(),os:z.string().max(32).nullable(),
  }).strict(),
  'security-detect.activity':z.object({
    id:idSchema,kind:z.enum(['massExport','massDelete','permissionChange','controlsWeakened']),count:taskcupNumber().int().positive().max(1000000000),
    factors:z.array(detectionFactorSchema).max(16).optional(),
  }).strict(),
  'security-detect.alert.changed':z.object({
    id:idSchema,kind:detectionKindSchema,severity:detectionSeveritySchema,status:detectionStatusSchema,
  }).strict(),
  'security-detect.rule.changed':dlpRuleChangedSchema,
  'security-detect.retroscan.changed':dlpRetroscanChangedSchema,
};
export const publicEvents = ['security-detect.alert.changed','security-detect.rule.changed','security-detect.retroscan.changed'] as const;
