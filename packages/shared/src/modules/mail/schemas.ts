import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { idSchema, pageSchema } from '../../common';
import { notificationKinds, defaultNotificationPreferences, extendedNotificationKinds, isReleaseNotification } from '../notification/schemas';

import { mailAddressSchema, mailHostSchema, mailPasswordSchema, mailPortSchema } from './validation';
export { mailAddressSchema, mailHostSchema, mailPasswordSchema, mailPortSchema } from './validation';

const mailDnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const dkimSchema = z.object({
  domain: z.string().trim().max(253).refine(value => value.includes('.') && value.split('.').every(part => mailDnsLabel.test(part))),
  selector: z.string().trim().regex(mailDnsLabel),
}).strict();

const smtpFields = z.object({
  host: mailHostSchema,
  port: mailPortSchema,
  security: z.enum(['tls', 'starttls']),
  username: z.string().trim().max(254).regex(/^[^\x00-\x1f\x7f]*$/).default(''),
  from: mailAddressSchema,
  unsubscribeAddress: mailAddressSchema.nullable().optional(),
}).strict();
export const mailSmtpSchema = smtpFields.extend({
  password: mailPasswordSchema,
  dkim: dkimSchema.extend({privateKey: z.string().trim().min(1).max(16384).optional()}).nullable().optional(),
});
export const mailSmtpViewSchema = smtpFields.extend({
  passwordConfigured: z.boolean(),
  dkim: dkimSchema.extend({privateKeyConfigured: z.boolean()}).nullable(),
});
export const mailTestSchema = z.object({to: mailAddressSchema}).strict();
export const mailTestStatusSchema = z.enum(['queued', 'sending', 'sent', 'failed', 'uncertain']);

export const mailPreferencesSchema = z.object({
  enabled: z.boolean(),
  digest: z.enum(['instant', 'daily']),
  format: z.enum(['html','text']).nullable().optional(),
  timing: z.enum(['grouped','immediate']).default('grouped'),
  events: z.object(Object.fromEntries(notificationKinds.map(kind => [
    kind, isReleaseNotification(kind) || extendedNotificationKinds.some(value => value === kind) ? z.boolean().default(true) : z.boolean(),
  ])) as Record<(typeof notificationKinds)[number], z.ZodBoolean | z.ZodDefault<z.ZodBoolean>>).strict(),
}).strict();

export const defaultMailPreferences: MailPreferences = {
  enabled: false,
  digest: 'instant',
  timing: 'grouped',
  events: {...defaultNotificationPreferences.events},
};

export type MailPreferences = z.infer<typeof mailPreferencesSchema>;
export type MailSmtpInput = z.infer<typeof mailSmtpSchema>;
export type MailSmtpView = z.infer<typeof mailSmtpViewSchema>;
export type MailTestStatus = z.infer<typeof mailTestStatusSchema>;

export const mailVerificationCodeSchema = z.object({code: z.string().regex(/^\d{8}$/)}).strict();

export * from './incoming';
export * from './templates';

export const mailQueueStateSchema = z.enum(['queued', 'preparing', 'retry', 'sending', 'sent', 'skipped', 'failed', 'uncertain']);
export const mailDeliveryErrorSchema = z.enum([
  'MAIL_QUEUE_EXPIRED', 'MAIL_ACK_UNKNOWN', 'MAIL_REJECTED', 'MAIL_TEMPORARY', 'MAIL_PREPARATION',
  'SMTP_AUTH', 'SMTP_TLS', 'SMTP_CONFIGURATION', 'SMTP_UNAVAILABLE',
]);
export const mailQueueFilterSchema = mailQueueStateSchema.or(z.literal('errors'));
export const mailQueuePageSchema = pageSchema.extend({state: mailQueueFilterSchema.optional()}).strict();
export const mailQueueRetrySchema = z.object({allowDuplicate: z.boolean().default(false)}).strict();
export const mailQueueItemSchema = z.object({
  id: idSchema, recipient: mailAddressSchema, issueKey: z.string().nullable(),
  kind: z.enum(['notification', 'digest', 'test', 'verification']),
  state: mailQueueStateSchema, attempts: taskcupNumber().int().nonnegative(),
  lastError: mailDeliveryErrorSchema.nullable(), createdAt: z.string().check(dateTimeCheck),
});
export const mailQueueStatusSchema = z.object({
  failed: taskcupNumber().int().nonnegative(), smtpError: mailDeliveryErrorSchema.nullable(), retryAt: z.string().check(dateTimeCheck).nullable(),
});
export type MailQueueItem = z.infer<typeof mailQueueItemSchema>;
export type MailQueueState = z.infer<typeof mailQueueStateSchema>;
export type MailDeliveryError = z.infer<typeof mailDeliveryErrorSchema>;
export type MailQueueStatus = z.infer<typeof mailQueueStatusSchema>;

const positiveInteger = taskcupNumber().int().min(1).max(2147483647);
export const mailQueueLimitsSchema = z.object({
  version:positiveInteger,
  ownerInFlight:positiveInteger,
  workerBatch:taskcupNumber().int().min(1).max(64),
  subscriptionPending:positiveInteger,
}).strict();
export type MailQueueLimits = z.infer<typeof mailQueueLimitsSchema>;
