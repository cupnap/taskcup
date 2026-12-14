import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';

const bytes=taskcupNumber().int().min(0).max(64*1024*1024);
export const pluginStorageQuotaSchema=z.object({
  bytes,sqlBytes:bytes,revision:taskcupNumber().int().min(0).max(2147483646),
}).strict();
export type PluginStorageQuota=z.infer<typeof pluginStorageQuotaSchema>;
