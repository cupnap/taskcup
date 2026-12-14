import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'export.manage': {scope: 'global', sysadmin: true, audit: true, pluginDenied: true, tokenScope: 'system:admin'},
  'export.jobs': {scope: 'global', authenticated: true, pluginDenied: true, tokenScope: 'read'},
} as const;
export const events = {
  'export.settings.changed': z.object({
    version: taskcupNumber().int().positive(), maxRows: taskcupNumber().int().positive(),
    maxFilesPerOwner: taskcupNumber().int().positive().optional(), maxBytesPerOwner: taskcupNumber().int().positive().optional(),
  }),
  'export.job.ready': z.object({taskId: idSchema}),
};
export const publicEvents = ['export.settings.changed'] as const;
