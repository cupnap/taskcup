import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {cidrSchema, ipSchema} from '../../validation';
import {idSchema} from '../../common';

export const classificationSchema=z.enum(['public','internal','confidential','restricted']);
export const policyBlockSchema=z.enum(['export','publicLinks','anonymous','attachments','apps','spreadsheets','mcp']);
export const policyCoverageSchema=z.object({blocks:z.array(policyBlockSchema)});
const name=z.string().trim().min(1).max(120).regex(/^[^\u0000\uD800-\uDFFF]+$/u);
const ids=z.array(idSchema.toLowerCase()).max(200);
export const dataPolicyRuleSchema=z.object({
  name,blocks:z.array(policyBlockSchema).min(1).max(7),
  appKeys:z.array(z.string().max(80).regex(/^[a-z][a-z0-9]*(?:[.-][a-z0-9]+)*$/)).max(100).optional(),
  projectIds:ids,classifications:z.array(classificationSchema).max(4),exceptProjectIds:ids,
}).strict();
export const authenticationRuleSchema=z.object({
  name,groupId:idSchema.toLowerCase().nullable(),external:z.boolean(),requireMfa:z.boolean(),requireSso:z.boolean(),
  blockTokens:z.boolean(),sessionHours:taskcupNumber().int().min(1).max(8760).nullable(),
  passwordMinLength:taskcupNumber().int().min(10).max(256).nullable(),
}).strict().refine(rule=>rule.external === (rule.groupId===null));
const domain=z.string().trim().toLowerCase().max(253).regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/);
export const accessPolicySettingsSchema=z.object({
  version:taskcupNumber().int().positive(),anonymous:z.boolean(),ipAllowlist:z.array(taskcupUnion([ipSchema,cidrSchema]).refine(value=>!value.includes('%'))).max(200),
  outgoingDomains:z.array(domain).max(200),dataRules:z.array(dataPolicyRuleSchema).max(100),
  authenticationRules:z.array(authenticationRuleSchema).max(100),
}).strict();
export const projectClassificationSchema=z.object({classification:classificationSchema.nullable()}).strict();
export const classificationResultSchema=projectClassificationSchema.extend({levels:z.array(classificationSchema)});
export type ClassificationResult=z.infer<typeof classificationResultSchema>;
export const guestAssignmentSchema=z.object({projectId:idSchema.nullable()}).strict();
export type AccessPolicySettings=z.infer<typeof accessPolicySettingsSchema>;
export type PolicyBlock=z.infer<typeof policyBlockSchema>;

export function isSystemPolicyEvent(event:string){
  return event==='policies.settings.changed' || event==='policies.guest.changed';
}
