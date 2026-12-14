import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';

export const pluginArchiveHardLimit=16*1024*1024;
export const pluginArchiveLimitsSchema=z.object({
  revision:taskcupNumber().int().positive().max(2147483647),
  archiveBytes:taskcupNumber().int().min(65536).max(pluginArchiveHardLimit),
  stagedPerOwner:taskcupNumber().int().min(1).max(100),
}).strict();
export type PluginArchiveLimits=z.infer<typeof pluginArchiveLimitsSchema>;
