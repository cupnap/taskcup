import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';

const local = z.object({driver: z.literal('local')}).strict();
const controls = /[\u0000-\u001f\u007f\uD800-\uDFFF]/u;
const s3 = z.object({
  driver: z.literal('s3'),
  endpoint: z.string().max(2048).regex(/^https?:\/\/[^/?#]+\/?$/i),
  region: z.string().min(1).max(64).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  bucket: z.string().min(3).max(63).regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])$/)
    .refine(value => !value.includes('..') && !/^\d+\.\d+\.\d+\.\d+$/.test(value)),
  prefix: z.string().max(240).refine(value => !controls.test(value) &&
    (value === '' || value.split('/').every(part => part.length && part !== '.' && part !== '..'))),
});

export const attachmentStorageSettingsSchema = z.discriminatedUnion('driver', [
  local,
  s3.extend({credentialsConfigured: z.boolean()}).strict(),
]);

export const attachmentStorageInputSchema = z.discriminatedUnion('driver', [
  local,
  s3.extend({
    prefix: s3.shape.prefix.default(''),
    accessKeyId: z.string().min(3).max(128).regex(/^[A-Za-z0-9._-]+$/).optional(),
    secretAccessKey: z.string().min(8).max(256).regex(/^[\x21-\x7e]+$/).optional(),
  }).strict(),
]).refine(value => value.driver === 'local' || !!value.accessKeyId === !!value.secretAccessKey, {
  message: 'Provide both S3 credentials together',
  path: ['secretAccessKey'],
});

export type AttachmentStorageSettings = z.infer<typeof attachmentStorageSettingsSchema>;
export type AttachmentStorageInput = z.input<typeof attachmentStorageInputSchema>;

const count = taskcupNumber().int().nonnegative();
export const attachmentMaintenanceSchema = z.object({
  keys: z.object({filesOnOldKeys: count, thumbnailsOnOldKeys: count, unverified: count, missingKeys: count, retiredOnOldKeys: count}),
  storage: z.object({uploads: count, deletions: count, errors: count}),
});
export type AttachmentMaintenance = z.infer<typeof attachmentMaintenanceSchema>;
