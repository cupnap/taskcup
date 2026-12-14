import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

const moduleKey=z.string().min(1).max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/);
export const pluginObjectStoreModuleSchema=z.object({key:moduleKey,storageClass:z.literal('standard')}).strict();
export const pluginObjectKeySchema=z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/);
export const pluginObjectChecksumSchema=z.string().regex(/^[a-f0-9]{64}$/);
export const pluginObjectETagSchema=z.string().length(38).regex(/^"[0-9a-f-]{36}"$/i).describe('Quoted revision from the ETag header');
export const pluginObjectMetadataSchema=z.object({
  key:pluginObjectKeySchema, revision:idSchema, sha256:pluginObjectChecksumSchema,
  size:taskcupNumber().int().nonnegative(), updatedAt:z.string(),
}).strict();
