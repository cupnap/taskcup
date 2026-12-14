import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import { idSchema } from '../../common';
import { siteBackupFormatSchema, siteBackupStateSchema } from './backup-values';

export const grants = {
  'site-export.view': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'site-export.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'site-export.download': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'site-export.project.view': {scope:'project',extensionRule:true,roles:['admin'],tokenScope:'project:admin',pluginDenied:true},
  'site-export.project.manage': {scope:'project',extensionRule:true,roles:['admin'],tokenScope:'project:admin',pluginDenied:true,audit:true},
} as const;

export const events = {
  'site-export.backup.changed': z.object({id:idSchema,format:siteBackupFormatSchema,state:siteBackupStateSchema}),
  'site-export.schedule.changed': z.object({enabled:z.boolean(),format:siteBackupFormatSchema}),
  'site-export.maintenance.changed': z.object({enabled:z.boolean()}),
  'site-export.site.restored': z.object({sandbox:z.boolean()}),
  'site-export.project.imported': z.object({
    projectId:idSchema,jobId:idSchema,mode:z.enum(['project','configuration']),version:taskcupNumber().int().positive(),
  }),
};
export const publicEvents = [
  'site-export.backup.changed','site-export.schedule.changed','site-export.maintenance.changed',
  'site-export.site.restored','site-export.project.imported',
] as const;
