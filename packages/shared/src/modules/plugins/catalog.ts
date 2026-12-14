import { z } from 'zod';
import { idSchema } from '../../common';

export const grants = {
  'plugins.manage': {scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true, audit:true},
  'plugins.configure': {scope:'global', sysadmin:true, projectFallback:'project.members.manage', tokenScope:'system:admin', pluginDenied:true, audit:true},
  'plugins.storage.read': {scope:'global',authenticated:true,pluginCredential:true},
  'plugins.storage.write': {scope:'global',authenticated:true,pluginCredential:true,audit:true},
  'plugins.remote.verify': {scope:'global',authenticated:true,pluginCredential:true},
  'plugins.view': {scope:'global', authenticated:true, sessionOnly:'Interactive plugin modules'},
  'plugins.request.read': {scope:'global', authenticated:true, tokenScope:'read', pluginDenied:true},
  'plugins.request.create': {scope:'global', authenticated:true, tokenScope:'write', pluginDenied:true, audit:true},
  'plugins.request.review': {scope:'global', sysadmin:true, tokenScope:'system:admin', pluginDenied:true, audit:true},
  'plugins.runtime.enqueue': {scope:'global', authenticated:true, pluginCredential:true},
  'plugins.runtime.webUrl': {scope:'global', authenticated:true, pluginCredential:true, audit:true},
  'plugins.workflow.skip': {scope:'global', sysadmin:true, sessionOnly:'Only the server records a skipped unavailable app rule', audit:true},
} as const;
export const events = {
  'plugins.operation':z.object({operationId:idSchema}),
  'plugins.request.changed':z.object({requestId:idSchema,operation:z.enum(['requested','approved','declined'])}),
  'plugins.runtime.queued':z.object({jobId:idSchema}),
  'plugins.deployment.changed':z.object({
    installationId:idSchema,
    operation:z.enum(['installed','updated','disabled','enabled','uninstalled']),
    environment:z.enum(['production','staging','development']),
  }),
};
export const publicEvents=['plugins.request.changed','plugins.deployment.changed'] as const;
