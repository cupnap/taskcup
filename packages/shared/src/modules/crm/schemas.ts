import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, offsetDateTimeCheck, urlCheck} from '../../validation';
import {idSchema} from '../../common';
import {issueCommentTextSchema} from '../issue/activity';
import {issueKeySchema} from '../issue/schemas';
import {crmProviderSchema} from './provider-schema';

export {crmProviderSchema,type CrmProvider} from './provider-schema';
const visibleText=(limit:number)=>z.string().trim().min(1).max(limit).regex(/^[^\u0000-\u001f\u007f]+$/u);
const secret=z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
const numberId=z.string().regex(/^[1-9]\d{0,18}$/);
export const crmVersionSchema=taskcupNumber().int().min(1).max(2147483647);
export const crmStatusMapSchema=z.object({
  todo:visibleText(80).optional(),
  in_progress:visibleText(80).optional(),
  done:visibleText(80).optional(),
}).strict();
export const crmCredentialSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('token'),token:secret}).strict(),
  z.object({kind:z.literal('zendesk-token'),email:z.string().email().max(254),token:secret}).strict(),
  z.object({kind:z.literal('oauth'),clientId:visibleText(512),clientSecret:secret,refreshToken:secret.optional()}).strict(),
]);
export type CrmCredential=z.infer<typeof crmCredentialSchema>;
const baseUrl=taskcupPipeline(taskcupPipeline(z.string().check(urlCheck).max(2048).pipe(z.string().refine(value=>{
  const url=new URL(value);
  return url.protocol==='https:'&&!url.username&&!url.password&&url.pathname==='/'&&!url.search&&!url.hash&&
    !/[\\\u0000-\u0020\u007f]/u.test(value);
},'Enter an HTTPS origin without a path, query or credentials'))).transform(value=>new URL(value).origin));
const settings=z.object({
  name:visibleText(120),actorId:idSchema,typeId:idSchema,statusMap:crmStatusMapSchema,exportComments:z.boolean(),
});
const webhookSecret=z.string().min(16).max(256).regex(/^[\x21-\x7e]+$/)
  .describe('HubSpot app secret, Zendesk signing secret, Salesforce SOAP endpoint key, or relay HMAC key');
export const crmConnectionInputSchema=settings.extend({
  provider:crmProviderSchema,baseUrl,portalId:numberId.optional(),credential:crmCredentialSchema,importChanges:z.boolean().optional(),
  webhookSecret:webhookSecret.optional(),
}).strict();
export const crmConnectionEditSchema=settings.extend({
  enabled:z.boolean(),credential:crmCredentialSchema,importChanges:z.boolean(),webhookSecret:webhookSecret.nullable(),
}).partial().extend({version:crmVersionSchema}).strict().refine(({version:_version,...fields})=>Object.keys(fields).length>0);
export const crmConnectionSchema=settings.extend({
  actorId:idSchema.nullable(),typeId:idSchema.nullable(),id:idSchema,provider:crmProviderSchema,baseUrl,
  portalId:numberId.nullable(),credentialConfigured:z.boolean(),enabled:z.boolean(),version:crmVersionSchema,
  authorization:z.enum(['configured','required']),importChanges:z.boolean(),webhookConfigured:z.boolean(),
});
export const crmImportInputSchema=z.object({
  recordId:z.string().trim().min(1).max(32).regex(/^[a-zA-Z0-9]+$/),
  issueKey:issueKeySchema.optional().describe('Link the existing work item instead of creating one'),
}).strict();
export const crmImportSchema=z.object({
  id:idSchema,connectionId:idSchema,provider:crmProviderSchema,recordId:crmImportInputSchema.shape.recordId,
  state:z.enum(['pending','linked','source-missing','access-revoked','failed']),
  issueKey:z.string().min(1).nullable().describe('Key of the linked Taskcup work item'),createdAt:z.string().check(dateTimeCheck),
  remoteMissing:z.boolean(),
});
export const crmOccurredAtSchema=z.string().check(offsetDateTimeCheck)
  .regex(/^(?!0000)\d{4}-.+(?:Z|[+-](?:0\d|1[0-5]):?[0-5]\d)$/,'Invalid CRM date or UTC offset')
  .refine(value=>{
    const utcYear=new Date(value).getUTCFullYear();
    return utcYear>=1 && utcYear<=9999;
  },'Invalid CRM date or UTC offset');
const crmFeedbackFields=z.object({
  eventId:visibleText(200),recordId:crmImportInputSchema.shape.recordId,occurredAt:crmOccurredAtSchema,
  status:visibleText(80).optional(),
  comment:z.object({id:visibleText(200),body:issueCommentTextSchema,
    internal:z.boolean().optional().describe('Restrict a provider note to the project’s internal CRM audience'),
  }).strict().optional(),
}).strict();
export const crmFeedbackSchema=crmFeedbackFields.refine(value=>value.status!==undefined || value.comment!==undefined);
export const crmNativeFeedbackSchema=crmFeedbackFields.extend({
  commentPrivacy:z.discriminatedUnion('action',[
    z.object({action:z.literal('make-private'),id:visibleText(200)}).strict(),
    z.object({action:z.literal('redact'),id:visibleText(200),body:issueCommentTextSchema}).strict(),
  ]).optional(),
}).refine(value=>value.status!==undefined || value.comment!==undefined || value.commentPrivacy!==undefined)
  .refine(value=>value.comment===undefined || value.commentPrivacy===undefined);
export const crmFeedbackReceiptSchema=z.object({id:idSchema});
export const crmWaitingDeliverySchema=z.object({
  id:idSchema,kind:z.enum(['import','status','comment']),connectionId:idSchema,provider:crmProviderSchema,
  recordId:crmImportInputSchema.shape.recordId,attempts:taskcupNumber().int().nonnegative(),
  nextAttemptAt:z.string().check(dateTimeCheck),lastError:z.string().nullable(),
});
export const crmRetryInputSchema=z.object({ids:z.array(idSchema).min(1).max(100).optional()}).strict();
export const crmRetryResultSchema=z.object({retried:taskcupNumber().int().nonnegative()});
export type CrmWaitingDelivery=z.infer<typeof crmWaitingDeliverySchema>;
export type CrmConnection=z.infer<typeof crmConnectionSchema>;
export type CrmConnectionInput=z.infer<typeof crmConnectionInputSchema>;
export type CrmConnectionEdit=z.infer<typeof crmConnectionEditSchema>;
export type CrmImport=z.infer<typeof crmImportSchema>;
export type CrmFeedback=z.infer<typeof crmFeedbackSchema>;
export type CrmNativeFeedback=z.infer<typeof crmNativeFeedbackSchema>;
