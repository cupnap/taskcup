import {z} from 'zod';
import {idSchema} from '../../common';

export const grants={
  'peer-sync.manage':{scope:'project',extensionRule:true,roles:['admin'],sysadmin:true,tokenScope:'project:admin',audit:true,pluginDenied:true},
  'peer-sync.view':{scope:'project',extensionRule:true,roles:['admin','member','viewer'],sysadmin:true,tokenScope:'read',pluginDenied:true},
} as const;

export const events={
  'peer-sync.project.batch':z.object({projectId:idSchema,siteId:idSchema,count:z.number().int().positive()}),
  'peer-sync.site.changed':z.object({projectId:idSchema,siteId:idSchema,operation:z.enum(['created','updated','deleted'])}),
  'peer-sync.configuration.changed':z.object({projectId:idSchema,siteId:idSchema}),
  'peer-sync.binding.changed':z.object({projectId:idSchema,issueId:idSchema,bindingId:idSchema,
    operation:z.enum(['linked','unlinked','synchronized','unavailable'])}),
};
export const publicEvents=['peer-sync.site.changed','peer-sync.configuration.changed','peer-sync.binding.changed'] as const;
