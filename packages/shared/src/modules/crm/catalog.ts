import {z} from 'zod';
import {idSchema} from '../../common';
import {crmProviderSchema} from './provider-schema';

export const grants={
  'crm.manage':{scope:'project',extensionRule:true,roles:['admin'],sysadmin:true,tokenScope:'project:admin',audit:true,pluginDenied:true},
  'crm.use':{scope:'project',extensionRule:true,roles:['admin','member'],sysadmin:true,tokenScope:'read',pluginDenied:true},
  'crm.notes.view':{scope:'project',extensionRule:true,roles:['admin','member'],sysadmin:true,tokenScope:'read',pluginDenied:true},
} as const;

export const events={
  'crm.connection.changed':z.object({projectId:idSchema,connectionId:idSchema,operation:z.enum(['created','updated','deleted','authorization-required'])}),
  'crm.record.linked':z.object({projectId:idSchema,issueId:idSchema,provider:crmProviderSchema}),
  'crm.record.synchronized':z.object({projectId:idSchema,issueId:idSchema,provider:crmProviderSchema}),
};

export const publicEvents=['crm.connection.changed','crm.record.linked','crm.record.synchronized'] as const;
