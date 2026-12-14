import {z} from 'zod';
import {idSchema} from '../../common';

export const grants = {
  'sso.manage': {scope:'global',sysadmin:true,audit:true,pluginDenied:true,tokenScope:'system:admin'},
} as const;
export const events = {
  'sso.configuration.changed': z.object({kind:z.enum(['policy','domain','provider']),id:idSchema.optional()}),
  'sso.group-sync.conflict': z.object({providerId:idSchema,groupId:idSchema,userId:idSchema}),
  'sso.signup.confirmed': z.object({userId:idSchema}),
  'sso.account.provisioned': z.object({providerId:idSchema,userId:idSchema}),
};
export const publicEvents = ['sso.configuration.changed','sso.account.provisioned','sso.signup.confirmed'] as const satisfies readonly (keyof typeof events)[];
