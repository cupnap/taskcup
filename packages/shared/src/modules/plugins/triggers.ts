import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import {urlCheck} from '../../validation';
import { idSchema } from '../../common';

const key=z.string().min(1).max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
const path=z.string().max(512).regex(/^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*$/);
const endpoint=z.object({key,path}).strict();
const scheduled=endpoint.extend({interval:z.enum(['fiveMinute','hour','day','week'])});
const inboundHeader=z.string().max(80).regex(/^[a-z][a-z0-9-]*$/).refine(name=>
  !/^(?:cookie|authorization|set-cookie|forwarded|host|proxy-.*|x-forwarded-.*|x-taskcup-.*)$/.test(name));
const web=endpoint.extend({
  verification:z.enum(['none','hmac']).optional(),
  headers:z.array(inboundHeader).max(8).refine(values=>new Set(values).size===values.length).optional(),
});
function unique(entries:ReadonlyArray<{key:string}>) {
  return new Set(entries.map(entry=>entry.key)).size===entries.length;
}
export const pluginTriggersSchema=z.object({
  scheduled:z.array(scheduled).max(5).refine(unique).optional(),
  web:z.array(web).max(16).refine(unique).optional(),
  queues:z.array(endpoint).max(16).refine(unique).optional(),
}).strict();
export const pluginRuntimePayloadSchema=z.object({payload:taskcupRecord(z.string(), z.unknown()),requestId:idSchema.optional()}).strict();
export const pluginWebTriggerSchema=z.object({
  requestId:idSchema,payload:z.string().min(2).max(16384),
}).strict();
export const pluginWebTriggerSignaturePattern=/^(\d{1,12})\.([a-f0-9]{64})$/;
export const pluginWebTriggerSignatureSchema=z.string().regex(pluginWebTriggerSignaturePattern).describe(
  'Unix time in seconds, a dot and hexadecimal HMAC-SHA256. Sign the time, a dot and a compact JSON array of installation ID, trigger key, request ID and payload string using the web-trigger key.',
);
export const pluginWebTriggerTokenSchema=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const pluginWebTriggerUrlInputSchema=z.object({
  rotate:z.boolean().optional(),expectedVersion:z.string().min(1).max(64).optional(),
}).strict();
export const pluginWebTriggerUrlSchema=z.object({url:z.string().check(urlCheck)}).strict();
export const pluginWebTriggerBodyLimit=8192;
export const pluginRuntimeReceiptSchema=z.object({id:idSchema}).strict();
export const pluginRuntimeJobSchema=pluginRuntimeReceiptSchema.extend({
  kind:z.enum(['scheduled','web','queues','postFunctions','automationActions']),
  moduleKey:key,
  state:z.enum(['pending','running','done','failed','cancelled']),
  attempts:taskcupNumber().int(),
  createdAt:z.string(),
  finishedAt:z.string().nullable(),
  errorCode:z.string().nullable(),
}).strict();
export const pluginRuntimeMetricsSchema=z.object({
  done:taskcupNumber().int().nonnegative(),failed:taskcupNumber().int().nonnegative(),
  cancelled:taskcupNumber().int().nonnegative(),attempts:taskcupNumber().int().nonnegative(),
}).strict();
