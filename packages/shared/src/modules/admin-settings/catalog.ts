import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';

export const grants = {
  'admin-settings.manage': {scope: 'global', sysadmin: true, audit: true, pluginDenied: true, tokenScope: 'system:admin'},
  'admin-settings.inspect': {scope: 'global', sysadmin: true, pluginDenied: true, tokenScope: 'system:admin'},
} as const;

export const events = {
  'admin-settings.changed': z.object({version: taskcupNumber().int().positive(), languagePacksVersion: taskcupNumber().int().positive().optional()}),
};

export const publicEvents = ['admin-settings.changed'] as const;
