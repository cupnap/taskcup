import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'chat.admin': {scope:'global',sysadmin:true,tokenScope:'system:admin',audit:true,pluginDenied:true},
  'chat.manage': {scope:'project',roles:['admin'],sysadmin:true,tokenScope:'project:admin',audit:true,pluginDenied:true},
  'chat.link': {scope:'global',authenticated:true,audit:true,pluginDenied:true,sessionOnly:'Linking an external identity requires an interactive account session'},
} as const;
export const events = {
  'chat.subscription.changed':z.object({id:idSchema,projectId:idSchema,operation:z.enum(['create','update','delete'])}),
  'chat.installation.changed':z.object({id:idSchema,operation:z.enum(['create','connect','disconnect','delete'])}),
  'chat.delivery.queued':z.object({id:idSchema}),
};
export const publicEvents = ['chat.subscription.changed','chat.installation.changed'] as const;
