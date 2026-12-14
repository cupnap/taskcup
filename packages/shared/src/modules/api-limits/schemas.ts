import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck} from '../../validation';
import {idSchema, pageResultSchema} from '../../common';

const capacity = taskcupNumber().int().min(1).max(1_000_000);
const bucket = z.object({capacity, refillPerMinute:capacity}).strict();
const userLimit = taskcupUnion([bucket,z.literal('blocked')]);
const overrides = taskcupRecord(idSchema,userLimit).refine(value=>Object.keys(value).length<=1000);
const issue = z.object({
  short:taskcupNumber().int().min(1).max(100),
  long:taskcupNumber().int().min(1).max(1000),
}).strict().refine(value=>value.long>=value.short,{path:['long']});
export const apiLimitPolicySchema = z.object({
  version:taskcupNumber().int().positive().max(2147483647),
  pointsPerHour:capacity.min(3).nullable(),
  burst:bucket.nullable(),
  issue:issue.nullable(),
  user:userLimit.nullable(),
  session:bucket.nullable(),
  ip:bucket.extend({ipv6Prefix:taskcupNumber().int().min(1).max(128).optional()}).nullable(),
  exemptUserIds:z.array(idSchema).max(1000),
  userOverrides:overrides,
}).strict();
export const apiLimitUpdateSchema = apiLimitPolicySchema.partial().required({version:true});
const account = z.object({id:idSchema,name:z.string()});
export const apiLimitDetailsSchema = apiLimitPolicySchema.extend({exemptUsers:z.array(account)});
export const apiLimitRestrictionSchema = z.object({
  userId:idSchema,
  userName:z.string(),
  kind:z.enum(['user','session']),
  retryAt:z.string().check(dateTimeCheck),
});
export const apiLimitRestrictedPage = pageResultSchema(apiLimitRestrictionSchema);
export type ApiLimitPolicy = z.infer<typeof apiLimitPolicySchema>;
export type ApiLimitUpdate = z.infer<typeof apiLimitUpdateSchema>;
export type ApiLimitDetails = z.infer<typeof apiLimitDetailsSchema>;
export type ApiLimitRestriction = z.infer<typeof apiLimitRestrictionSchema>;
