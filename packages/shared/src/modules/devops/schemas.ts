import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {offsetDateTimeCheck, urlCheck} from '../../validation';
import { idSchema, pageSchema } from '../../common';
export * from './triggers';
import { devopsEnvironmentSchema, devopsProviderSchema, devopsText as text } from './record-enums';

export {devopsEnvironmentSchema,devopsEnvironmentTypeSchema,devopsProviderSchema} from './record-enums';
export * from './report-schemas';
const timestamp = z.string().check(offsetDateTimeCheck).refine(value => Number.isFinite(Date.parse(value)) && Number(value.slice(0,4)) > 0);
const url = taskcupPipeline(z.string().max(2048).check(urlCheck).transform((value, ctx) => {
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    ctx.addIssue({code:'custom',message:'An HTTP(S) URL without embedded credentials is required',continue:true});
    return z.NEVER;
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.href;
}));

export const devopsKindSchema = z.enum(['build','deployment','flag','vulnerability']);
export const devopsExecutionStatusSchema = z.enum([
  'unknown', 'pending', 'in_progress', 'successful', 'failed', 'cancelled', 'rolled_back',
]);
export const devopsSeveritySchema = z.enum(['unknown','low','medium','high','critical']);
const environmentFlag = z.object({
  environment:devopsEnvironmentSchema, enabled:z.boolean(), rollout:taskcupNumber().min(0).max(100).optional(),
}).strict();
const execution = z.object({status:devopsExecutionStatusSchema});
const publicRecord = z.object({
  provider:devopsProviderSchema, pipelineId:text(255), externalId:text(280),
  displayName:text(350), url:url.nullable().optional(), lastUpdated:timestamp,
});

function variants<T extends z.ZodRawShape>(base: z.ZodObject<T>) {
  return [
    base.extend({kind:z.literal('build'),...execution.shape}).strict(),
    base.extend({kind:z.literal('deployment'),...execution.shape,environment:devopsEnvironmentSchema}).strict(),
    base.extend({kind:z.literal('flag'),enabled:z.boolean(),rollout:taskcupNumber().min(0).max(100).optional(),
      environments:z.array(environmentFlag).max(40).default([])}).strict(),
    base.extend({kind:z.literal('vulnerability'),severity:devopsSeveritySchema,status:z.enum(['open','resolved','dismissed'])}).strict(),
  ] as const;
}

const identity = publicRecord.pick({provider:true,pipelineId:true,externalId:true});
const sequence = taskcupNumber().int().nonnegative().safe();
const reference = z.string().max(100).regex(/^[A-Z][A-Z0-9_]+-[1-9][0-9]{0,9}$/)
  .refine(value => Number(value.split('-')[1]) <= 2147483647);
export const devopsRecordSchema = z.discriminatedUnion('kind',variants(publicRecord.extend({
  sequence, issueKeys:z.array(reference).max(50),
})));
const deletion = identity.extend({kind:devopsKindSchema,sequence,deleted:z.literal(true)}).strict();
export const devopsRecordInputSchema = taskcupUnion([devopsRecordSchema,deletion]);
export const devopsItemSchema = z.discriminatedUnion('kind',variants(publicRecord.extend({id:idSchema})));
export const devopsProjectItemSchema = z.discriminatedUnion('kind',variants(publicRecord.extend({
  id:idSchema,issueKeys:z.array(reference),
})));
export const devopsBulkSchema = z.object({records:z.array(devopsRecordInputSchema).min(1).max(100)}).strict()
  .refine(({records:items}) => items.every(record => 'deleted' in record || record.kind==='vulnerability' || record.issueKeys.length>0),
    'Builds, deployments and flags need at least one issue key')
  .refine(({records: items}) => new Set(items.map(x => JSON.stringify([x.kind,x.provider,x.pipelineId,x.externalId]))).size === items.length,
    'Duplicate record identity');
export const devopsAcceptedSchema = z.object({accepted:z.literal(true)}).strict();
export const devopsPageSchema = pageSchema.extend({kind:devopsKindSchema.optional()}).strict();
export const devopsTriageSchema = z.object({title:text(300),description:z.string().max(10000).regex(/^[^\u0000\ud800-\udfff]*$/u).optional()}).strict();
export const devopsTriageResultSchema = z.object({key:reference}).strict();
export const devopsRetentionSettingsSchema = z.object({
  version:taskcupNumber().int().min(1).max(2147483646),
  days:taskcupNumber().int().min(1).max(3650),
}).strict();
export type DevopsRetentionSettings = z.output<typeof devopsRetentionSettingsSchema>;
export type DevopsRecordInput = z.output<typeof devopsRecordInputSchema>;
export type DevopsItem = z.output<typeof devopsItemSchema>;
export type DevopsProjectItem = z.output<typeof devopsProjectItemSchema>;
export type DevopsPage = z.output<typeof devopsPageSchema>;
