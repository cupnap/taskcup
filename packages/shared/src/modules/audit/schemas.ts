import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, ipSchema, offsetDateTimeCheck} from '../../validation';
import {idSchema, pageSchema} from '../../common';

const timestamp = taskcupPipeline(z.string().check(offsetDateTimeCheck).max(40).refine(value => {
  const year = new Date(value).getUTCFullYear();
  return year >= 1 && year <= 9999;
}).transform(value => {
  // Normalize the zone while preserving PostgreSQL's microsecond precision.
  const seconds = new Date(value).toISOString().slice(0,19);
  const fraction = /[.](\d+)/.exec(value)?.[1] ?? '';
  return seconds + '.' + fraction.slice(0,6).padEnd(6,'0') + 'Z';
}));
export const auditAreaSchema = z.enum(['security','users','permissions','apps','fields','workflows','content','system']);
export const auditCoverageSchema = z.enum(['off','base','advanced','full']);
export const auditLevelSchema = z.enum(['base','advanced','full']);
export const auditOutcomeSchema = z.enum(['success','failure']);
export const auditSettingsSchema = z.object({
  version:taskcupNumber().int().positive().max(2_147_483_647),
  coverage:z.object({
    security:auditCoverageSchema, users:auditCoverageSchema, permissions:auditCoverageSchema, apps:auditCoverageSchema,
    fields:auditCoverageSchema, workflows:auditCoverageSchema, content:auditCoverageSchema, system:auditCoverageSchema,
  }).strict(),
  streamEnabled:z.boolean(),
}).strict();
export type AuditSettings = z.infer<typeof auditSettingsSchema>;

const filters = {
  from: timestamp.optional(),
  to: timestamp.optional(),
  actorId: idSchema.optional(),
  projectId: idSchema.optional(),
  area:auditAreaSchema.optional(),
  outcome:auditOutcomeSchema.optional(),
  ip:ipSchema.optional(),
  action: z.string().max(128).regex(/^[a-z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*(?:\.[a-zA-Z][a-zA-Z0-9]*(?:-[a-zA-Z0-9]+)*)+$/).optional(),
};
const inOrder = (q:{from?:string;to?:string}) => !q.from || !q.to || q.from <= q.to;
export const auditQuerySchema = pageSchema.extend(filters).refine(inOrder);
export const auditExportQuerySchema = z.object({
  ...filters, format:z.enum(['csv','json','jsonl']).default('csv'),
}).strict().refine(inOrder);
export const auditSessionEventSchema = z.enum([
  'signedIn','signedOut','signInFailed','signInChallenged','signInThrottled','twoFactorSignIn','federatedSignIn','directorySignIn',
]);
export const auditControlEventSchema = z.enum(['auditCoverageReduced','detectionWeakened']);
export const auditFactorEventSchema = z.enum([
  'totpEnabled','totpDisabled','recoveryCodesRegenerated','passkeyRegistered','passkeyRemoved','factorsReset','administratorVerified',
]);

export const auditCredentialEventSchema = z.enum([
  'tokenCreated','tokenRevoked','serviceAccountCreated','serviceAccountDisabled','serviceAccountEnabled',
  'oauthConsent','oauthDeclined','oauthCodeIssued','oauthMachineIssued','oauthRotated','oauthReuseDetected','oauthCodeReuseDetected','oauthRevoked',
]);
export type AuditCredentialEvent = z.infer<typeof auditCredentialEventSchema>;

export const auditEntrySchema = z.object({
  id:idSchema, at:z.string().check(dateTimeCheck), actorId:idSchema.nullable(), via:z.enum(['session','token','service','plugin','system','mcp']),
  oauthClientName:z.string().max(120).nullable().optional(), oauthClientId:idSchema.nullable().optional(), pluginKey:z.string().max(80).nullable(), credentialId:idSchema.nullable(), action:z.string(), objectId:idSchema.nullable(), projectId:idSchema.nullable(),
  event:taskcupUnion([auditCredentialEventSchema,auditSessionEventSchema,auditFactorEventSchema,auditControlEventSchema,z.literal('guestProjectAdminRevoked')]).nullable(), objectName:z.string().max(120).nullable(),
  ip:ipSchema.nullable(), userAgent:z.string(), outcome:auditOutcomeSchema, area:auditAreaSchema, level:auditLevelSchema,
  details:z.object({method:z.string(),route:z.string(),rows:taskcupNumber().int().nonnegative().optional(),filter:z.string().max(1000).optional(),
    cancelledJobs:taskcupNumber().int().positive().optional(),issueKeys:z.array(z.string()).optional()}).strict(),
}).strict();
export type AuditEntry = z.infer<typeof auditEntrySchema>;
