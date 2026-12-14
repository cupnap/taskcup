import { z } from 'zod';
import { idSchema } from '../../common';
import { observabilityAlertEventStateSchema, observabilityAlertSeveritySchema, observabilityCheckNameSchema,
  observabilityLogLevelSchema, observabilityExportStateSchema } from './schemas';

export const grants = {
  'observability.scrape': {scope:'global',authenticated:true,tokenOnly:true,tokenScope:'monitoring',pluginDenied:true},
  'observability.view': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true},
  'observability.manage': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'observability.support': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
  'observability.export': {scope:'global',sysadmin:true,tokenScope:'system:admin',pluginDenied:true,audit:true},
} as const;

export const events = {
  'observability.alert.changed': z.object({id:idSchema, check:observabilityCheckNameSchema,
    severity:observabilityAlertSeveritySchema, state:observabilityAlertEventStateSchema}),
  'observability.logging.changed': observabilityLogLevelSchema,
  'observability.export.changed': z.object({id:idSchema,state:observabilityExportStateSchema}),
};
export const publicEvents = ['observability.alert.changed','observability.logging.changed','observability.export.changed'] as const;
