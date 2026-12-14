import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { idSchema } from '../../common';
import { siteBackupFormatSchema, siteBackupStateSchema } from './backup-values';

export { siteBackupFormatSchema, siteBackupStateSchema };
export { siteBackupEncryptedMagic } from './backup-values';
export * from './project-schemas';
export const siteBackupRequestSchema = z.object({format:siteBackupFormatSchema}).strict();
export const siteBackupSchema = z.object({
  id:idSchema,
  format:siteBackupFormatSchema,
  source:z.enum(['manual','scheduled']),
  state:siteBackupStateSchema,
  createdAt:z.string().check(dateTimeCheck),
  startedAt:z.string().check(dateTimeCheck).nullable(),
  finishedAt:z.string().check(dateTimeCheck).nullable(),
  verifiedAt:z.string().check(dateTimeCheck).nullable(),
  encrypted:z.boolean(),
  sizeBytes:taskcupNumber().int().positive().nullable(),
  errorCode:z.enum(['BACKUP_FAILED','VERIFICATION_FAILED','BACKUP_INTERRUPTED']).nullable(),
}).strict();
export type SiteBackup = z.infer<typeof siteBackupSchema>;

export const siteRestoreRequestSchema = z.object({confirmation:z.literal('RESTORE')}).strict();
export const siteRestoreUploadChunkBytes = 4 * 1024 ** 2;
export const siteRestoreUploadLargestBytes = 3 * 1024 ** 4;
const uploadBytes = taskcupNumber().int().min(0).max(siteRestoreUploadLargestBytes);
export const siteRestoreUploadStartSchema = z.object({
  id:idSchema,
  size:uploadBytes.positive(),
}).strict();
export const siteRestoreUploadOffsetSchema = z.object({
  offset:taskcupPipeline(taskcupPipeline(z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number)).pipe(uploadBytes)),
}).strict();
export const siteRestoreUploadSchema = z.object({id:idSchema,received:uploadBytes}).strict();
export const siteRestoreSchema = z.object({
  id:idSchema,
  backupId:idSchema,
  state:z.enum(['queued','running','completed','failed']),
  errorCode:z.enum(['SITE_RESTORE_FAILED','SITE_RESTORE_INTERRUPTED','SITE_RESTORE_AUTH']).nullable(),
}).strict();
export type SiteRestore = z.infer<typeof siteRestoreSchema>;

export const siteBackupScheduleInputSchema = z.object({
  enabled:z.boolean(),
  revision:idSchema,
  format:siteBackupFormatSchema,
  intervalHours:taskcupNumber().int().min(1).max(720),
  retentionDays:taskcupNumber().int().min(1).max(3650),
}).strict();
export const siteBackupScheduleSchema = siteBackupScheduleInputSchema.extend({
  nextRunAt:z.string().check(dateTimeCheck).nullable(),
});
export type SiteBackupSchedule = z.infer<typeof siteBackupScheduleSchema>;

export const siteMaintenanceSchema = z.object({
  enabled:z.boolean(),
  message:z.string().max(500).regex(/^[^\0\p{Cs}]*$/u),
}).strict();
export const siteMaintenanceSettingsSchema = siteMaintenanceSchema.extend({revision:idSchema});
export type SiteMaintenanceSettings = z.infer<typeof siteMaintenanceSettingsSchema>;
