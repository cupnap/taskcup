import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {dateTimeCheck} from '../../validation';
import { idSchema } from '../../common';
import { mailAddressSchema, mailHostSchema, mailPasswordSchema, mailPortSchema } from './validation';

const mailbox = taskcupPipeline(z.string().trim().min(1).max(255).regex(/^[^\p{Cc}\p{Cs}]+$/u)
  .transform(name => name.toUpperCase() === 'INBOX' ? 'INBOX' : name));
const dnsLabel = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const authservId = taskcupPipeline(z.string().trim().max(253)
  .refine(value => value.split('.').every(part => dnsLabel.test(part)))
  .transform(value => value.toLowerCase())).nullable().default(null);

const mailHandlerFields = z.object({
  host: taskcupPipeline(mailHostSchema.transform(host => host.toLowerCase())),
  port: mailPortSchema,
  username: z.string().trim().min(1).max(254).regex(/^[^\p{Cc}\p{Cs}]+$/u),
  address: taskcupPipeline(mailAddressSchema.transform(address => address.toLowerCase())),
  folder: mailbox.default('INBOX'),
  successFolder: mailbox.nullable().default(null),
  errorFolder: mailbox.default('Taskcup Errors'),
  intervalSeconds: taskcupNumber().int().min(15).max(3600).default(60),
  enabled: z.boolean().default(true),
  createIssue: z.boolean().default(true),
  commentOnReply: z.boolean().default(true),
  issueTypeId: idSchema.nullable().default(null),
  componentId: idSchema.nullable().default(null),
  unknownSender: z.enum(['reject', 'serviceAccount']).default('reject'),
  serviceAccountId: idSchema.nullable().default(null),
  requireAuthentication: z.boolean().default(false),
  authservId,
  senderLimitPerHour: taskcupNumber().int().min(1).max(600).default(30),
}).strict();

export const mailHandlerSchema = mailHandlerFields.extend({password: mailPasswordSchema}).superRefine((value, ctx) => {
  function invalid(field: keyof typeof value, message: string) {
    ctx.addIssue({code: 'custom', path: [field], message});
  }
  if (!value.createIssue && !value.commentOnReply) invalid('createIssue', 'Select an action');
  if (value.errorFolder === value.folder) invalid('errorFolder', 'Use a different folder for errors');
  if (value.successFolder === value.folder || value.successFolder === value.errorFolder)
    invalid('successFolder', 'Use a separate processed folder');
  if (value.unknownSender === 'serviceAccount' && (!value.serviceAccountId || !value.createIssue))
    invalid('serviceAccountId', 'Select a service account and enable issue creation');
  if (value.requireAuthentication && !value.authservId)
    invalid('authservId', 'Specify the trusted Authentication-Results service');
});

export const mailHandlerViewSchema = mailHandlerFields.extend({
  id: idSchema, projectId: idSchema, passwordConfigured: z.boolean(),
});

const option = z.object({id: idSchema, name: z.string()});
export const mailHandlerOptionsSchema = z.object({
  types: z.array(option),
  components: z.array(option.extend({fieldName: z.string(), typeIds: z.array(idSchema)})),
  serviceAccounts: z.array(option),
}).strict();

export const mailHandlerLogCodeSchema = z.enum([
  'IMAP_OK', 'IMAP_AUTH', 'IMAP_CONNECTION', 'IMAP_FOLDER', 'IMAP_DISPOSITION',
  'MAIL_CREATED', 'MAIL_COMMENTED', 'MAIL_DUPLICATE', 'MAIL_AUTOMATIC', 'MAIL_AUTHENTICATION',
  'MAIL_SENDER', 'MAIL_RATE_LIMIT', 'MAIL_NO_REPLY', 'MAIL_REPLY_INVALID',
  'MAIL_FORBIDDEN', 'MAIL_EMPTY', 'MAIL_TOO_LARGE', 'MAIL_MALFORMED', 'MAIL_ATTACHMENT', 'MAIL_ATTACHMENTS_DISABLED', 'MAIL_ATTACHMENT_TOO_LARGE', 'MAIL_PROCESSING',
]);
export const mailHandlerLogSchema = z.object({
  id: idSchema,
  at: z.string().check(dateTimeCheck),
  kind: z.enum(['connection', 'message']),
  status: z.enum(['success', 'rejected', 'error', 'ignored']),
  code: mailHandlerLogCodeSchema,
  issueId: idSchema.nullable(),
  senderAuthenticated: z.boolean().nullable(),
});
export type MailHandlerInput = z.infer<typeof mailHandlerSchema>;
export type MailHandlerView = z.infer<typeof mailHandlerViewSchema>;
export type MailHandlerOptions = z.infer<typeof mailHandlerOptionsSchema>;
export type MailHandlerLog = z.infer<typeof mailHandlerLogSchema>;
