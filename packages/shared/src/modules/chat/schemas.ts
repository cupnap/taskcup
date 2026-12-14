import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema,nameSchema} from '../../common';

export const chatProviderSchema = z.enum(['slack','teams']);
export type ChatProvider = z.infer<typeof chatProviderSchema>;
const secret = z.string().min(16).max(1024).regex(/^[\x21-\x7e]+$/);
export const chatInstallationCreateSchema = z.discriminatedUnion('provider',[
  z.object({provider:z.literal('slack'),name:nameSchema,appId:z.string().regex(/^A[A-Z0-9]{2,32}$/),
    clientId:z.string().regex(/^\d{1,24}\.\d{1,24}$/),clientSecret:secret,signingSecret:secret}).strict(),
  z.object({provider:z.literal('teams'),name:nameSchema,appId:idSchema,tenantId:idSchema,clientSecret:secret}).strict(),
]);
export const chatInstallationSchema = z.object({
  id:idSchema,provider:chatProviderSchema,name:nameSchema,appId:z.string(),connected:z.boolean(),disabled:z.boolean(),
});
export const chatLinkProofSchema = z.object({code:z.string().regex(/^[A-Za-z0-9_-]{32}$/)}).strict();
export const chatLinkSchema = z.object({
  id:idSchema,provider:chatProviderSchema,installationName:nameSchema,notifications:z.boolean(),securityAlerts:z.boolean(),
});
export const chatLinkPreferencesSchema = chatLinkSchema.pick({notifications:true,securityAlerts:true}).strict();
export const chatIssueEventSchema = z.enum(['issue.created','issue.updated','issue.commented']);
export const chatChannelSchema = z.object({id:idSchema,provider:chatProviderSchema,installationName:nameSchema,name:nameSchema});
export const chatSubscriptionInputSchema = z.object({
  channelId:idSchema,
  query:z.string().trim().max(8192).regex(/^[^\0]*$/).default(''),
  events:z.array(chatIssueEventSchema).min(1).max(3).refine(a=>new Set(a).size===a.length),
}).strict();
export const chatSubscriptionCreateSchema = chatSubscriptionInputSchema.extend({confirmAudience:z.literal(true)});
export const chatDeliveryStateSchema = z.enum([
  'queued','running','sending','retrying','sent','skipped','failed','cancelled','uncertain',
]);
export const chatDeliverySchema = z.object({
  id:idSchema,provider:chatProviderSchema,state:chatDeliveryStateSchema,
  createdAt:z.string().check(dateTimeCheck),attempts:taskcupNumber().int().nonnegative(),retryable:z.boolean(),
});
export const chatDeliveryRetrySchema = z.object({allowDuplicate:z.boolean()}).strict();
export type ChatDeliveryItem = z.infer<typeof chatDeliverySchema>;
export const chatSubscriptionSchema = chatSubscriptionInputSchema.extend({id:idSchema,channel:chatChannelSchema});
export type ChatInstallation = z.infer<typeof chatInstallationSchema>;
export type ChatInstallationCreate = z.infer<typeof chatInstallationCreateSchema>;
export type ChatLink = z.infer<typeof chatLinkSchema>;
export type ChatLinkPreferences = z.infer<typeof chatLinkPreferencesSchema>;
export type ChatChannel = z.infer<typeof chatChannelSchema>;
export type ChatSubscriptionInput = z.infer<typeof chatSubscriptionInputSchema>;
export type ChatSubscription = z.infer<typeof chatSubscriptionSchema>;
