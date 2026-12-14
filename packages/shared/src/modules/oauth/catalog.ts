import {z} from 'zod';
import {idSchema} from '../../common';

const sessionOnly = 'A signed-in user must manage delegated access';
export const grants = {
  'oauth.self': {scope:'global',authenticated:true,sessionOnly,pluginDenied:true,audit:true},
  'oauth.manage': {scope:'global',sysadmin:true,sessionOnly,pluginDenied:true,audit:true},
  'oauth.register': {requiredCredential:'personal',scope:'global',authenticated:true,tokenScope:'write',pluginDenied:true,audit:true},
  'oauth.resources': {requiredCredential:'oauth',scope:'global',authenticated:true,tokenScope:'read'},
  'oauth.webhooks': {requiredCredential:'oauth',scope:'project',roles:['admin','member','viewer'],tokenScope:'read',audit:true,pluginDenied:true},
} as const;
export const events = {
  'oauth.peer.job': z.object({linkId:idSchema,runId:idSchema}),
  'oauth.client.changed': z.object({clientId:idSchema}),
  'oauth.grant.changed': z.object({clientId:idSchema,userId:idSchema}),
  'oauth.policy.changed': z.object({}),
};
export const publicEvents = ['oauth.client.changed','oauth.grant.changed','oauth.policy.changed'] as const;
