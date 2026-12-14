import {z} from 'zod';
import {taskcupUnion,taskcupNumber,dateTimeCheck,idSchema,searchPageSchema} from '@taskcup/shared';
import {organizationFilters,socialProvider} from './social';

const text = (length:number) => z.string().trim().min(1).max(length).refine(v=>!v.includes('\0'));
export const domainName = z.string().trim().toLowerCase().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
const https = text(2048).refine(value => {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search;
});
const attribute = text(256);
const workspace = z.string().trim().regex(/^T[A-Z0-9]{1,63}$/);
const enterprise = z.string().trim().regex(/^E[A-Z0-9]{1,63}$/);
const oidc = z.object({issuer:https,clientId:text(512),groupsAttribute:attribute.optional(),
  googleHostedDomains:z.array(domainName).max(100).optional(),slackTeamIds:z.array(workspace).max(100).optional(),
  slackEnterpriseIds:z.array(enterprise).max(100).optional(),microsoftTenantIds:z.array(idSchema).max(100).optional(),
}).strict();
const saml = z.object({entityId:text(2048),entryPoint:https,certificate:text(16384),spCertificate:text(16384),
  secondaryCertificate:text(16384).optional(),clockSkewSeconds:taskcupNumber().int().min(0).max(300).optional(),
  groupsAttribute:attribute.optional(),emailAttribute:attribute.optional(),nameAttribute:attribute.optional()}).strict();
const mapping = z.object({attribute,groupId:idSchema}).strict();
const common = {domainOnly:z.boolean().optional(),name:text(120),jit:z.boolean(),enabled:z.boolean(),
  mappings:z.array(mapping).max(200).default([]),secret:text(32768).optional()};
export const providerInput = z.discriminatedUnion('protocol',[
  z.object({...common,protocol:z.literal('saml'),config:saml}).strict(),
  z.object({...common,protocol:z.literal('oidc'),config:oidc}).strict(),
]).superRefine((provider,ctx)=>{
  if (provider.protocol!=='oidc') return;
  const kind = socialProvider(provider.config.issuer);
  for (const [key,providerKind] of organizationFilters) {
    if (provider.config[key]?.length && kind!==providerKind)
      ctx.addIssue({code:'custom',path:['config',key],message:'This filter is unavailable for the configured issuer'});
  }
});
export const publicProvider = z.object({id:idSchema,name:z.string(),protocol:z.enum(['saml','oidc'])});
export const providerOutput = publicProvider.extend({domainOnly:z.boolean(),enabled:z.boolean(),jit:z.boolean(),config:taskcupUnion([oidc,saml]),
  mappings:z.array(mapping),secretConfigured:z.boolean()});
export const domainSettings = z.object({approved:z.boolean(),providerId:idSchema.nullable(),claimed:z.boolean()}).strict();
export const domainOutput = domainSettings.extend({id:idSchema,name:domainName,verified:z.boolean(),verificationExpiresAt:z.string().check(dateTimeCheck).nullable(),challenge:z.string()});
export const managedAccount = z.object({id:idSchema,name:z.string(),email:z.string(),domain:z.string()});
export const policySchema = z.object({signup:z.enum(['closed','approved','public']),restrictInvites:z.boolean(),
  requireSsoGroupIds:z.array(idSchema).max(500),allowedProviderIds:z.array(idSchema).max(500),blockPersonalTokens:z.boolean()}).strict();
export const policyInput = policySchema.partial({allowedProviderIds:true,blockPersonalTokens:true});
const direction = z.enum(['asc','desc']).default('asc');
export const providerPage = searchPageSchema.extend({order:z.enum(['name','protocol','enabled']).default('name'),direction});
export const domainPage = searchPageSchema.extend({order:z.enum(['name','verified','approved']).default('name'),direction});
export const accountPage = searchPageSchema.extend({order:z.enum(['name','email','domain']).default('name'),direction});
