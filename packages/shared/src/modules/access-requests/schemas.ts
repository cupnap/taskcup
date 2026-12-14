import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, urlCheck} from '../../validation';
import {emailSchema, idSchema, pageSchema, searchPageSchema} from '../../common';
import {captchaSchema, inviteSchema} from '../identity/schemas';
import {issueKeySchema} from '../issue/schemas';
import {projectKeySchema} from '../projects/schemas';

const groupIds = z.array(taskcupPipeline(idSchema.transform(value => value.toLowerCase()))).max(100)
  .refine(values => new Set(values).size === values.length, 'Choose each group once')
  .optional();

export const directoryInviteSchema = inviteSchema.extend({
  groupIds,
  delivery: z.enum(['link','email']).optional(),
});

const invitationReceipt = z.object({userId:idSchema, expiresAt:z.string().check(dateTimeCheck)});
export const invitationLinkSchema = invitationReceipt.extend({url:z.string().check(urlCheck)}).strict();
export const invitationResultSchema = taskcupUnion([
  invitationLinkSchema,
  invitationReceipt.extend({delivery:z.literal('email')}).strict(),
]);
export type InvitationResult = z.infer<typeof invitationResultSchema>;

export const invitationImportSchema = z.object({
  csv: z.string().min(1).max(92_000).regex(/^[^\0]*$/),
  groupIds,
}).strict();
export const invitationImportResultSchema = z.object({
  invited: taskcupNumber().int().nonnegative(),
  errors: z.array(z.object({row:taskcupNumber().int().min(2), code:z.enum(['INVALID_INPUT','EMAIL_IN_USE','SSO_INVITE_DOMAIN'])}).strict()),
}).strict();
export type InvitationImportResult = z.infer<typeof invitationImportResultSchema>;

export const accessRequestReceivedSchema = z.object({status:z.literal('received')}).strict();
export const invitationAvailabilitySchema = z.object({available:z.boolean()}).strict();
export const siteAccessRequestSchema = inviteSchema.extend({
  captcha:captchaSchema.optional().describe('Required for submission. Obtain a single-use challenge from POST /access-requests/captcha.'),
});
export const accessRequestResourceSchema = z.discriminatedUnion('target', [
  z.object({target:z.literal('project'), reference:taskcupUnion([idSchema,taskcupPipeline(z.string().trim().toUpperCase().pipe(projectKeySchema))])}).strict(),
  z.object({target:z.literal('issue'), reference:taskcupUnion([idSchema,issueKeySchema])}).strict(),
]);
export const accessRequestMentionSchema = z.object({userIds:z.array(idSchema).min(1).max(50)}).strict();
export const accessRequestMentionSearchSchema = searchPageSchema.extend({q:z.string().trim().min(2).max(120).regex(/^[^\0]*$/)});
export const accessRequestDecisionSchema = z.object({decision:z.enum(['approved','declined'])}).strict();
const status = z.enum(['pending','approved','declined']);
export const accessRequestPageSchema = pageSchema.extend({status:status.optional()});
export const accessRequestSchema = z.object({
  id:idSchema,
  kind:z.enum(['site','invitation','project','issue','mention']),
  status,
  userId:idSchema.nullable(),
  projectId:idSchema.nullable(),
  issueId:idSchema.nullable(),
  name:z.string().nullable(),
  email:emailSchema.nullable(),
  reference:z.string().nullable(),
  createdAt:z.string().check(dateTimeCheck),
  decidedAt:z.string().check(dateTimeCheck).nullable(),
}).strict();
export type AccessRequest = z.infer<typeof accessRequestSchema>;
