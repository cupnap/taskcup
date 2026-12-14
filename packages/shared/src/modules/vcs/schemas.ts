import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {offsetDateTimeCheck} from '../../validation';
import { idSchema, nameSchema } from '../../common';

import { vcsProviderSchema, type VcsProvider } from './provider';
export { vcsProviderSchema, type VcsProvider } from './provider';

export const vcsDefaultUrls: Readonly<Record<VcsProvider,string>> = {
  gitlab:'https://gitlab.com',
  bitbucket:'https://api.bitbucket.org',
  github:'https://api.github.com',
  gitea:'',
  'bitbucket-dc':'',
};

const url = z.string().trim().min(1).max(2048);
const secret = z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/);
export const vcsCiHistoryProviders: readonly VcsProvider[] = ['github','gitea','bitbucket-dc'];
export const vcsCiHistoryDaysSchema = taskcupNumber().int().min(0).max(365);
const connectionSettings = z.object({
  name:nameSchema,
  baseUrl:url,
  publicUrl:url.nullish(),
  apiToken:secret.optional(),
  webhookSecret:secret,
  smartCommits:z.boolean(),
  ciHistoryDays:vcsCiHistoryDaysSchema,
});
export const vcsConnectionCreateSchema = connectionSettings.extend({
  provider:vcsProviderSchema,
  baseUrl:url.optional(),
  smartCommits:z.boolean().default(false),
  ciHistoryDays:vcsCiHistoryDaysSchema.default(0),
}).strict();
export const vcsConnectionUpdateSchema = connectionSettings.omit({baseUrl:true}).extend({
  apiToken:secret.nullable(),expectedCiHistoryDays:vcsCiHistoryDaysSchema,
}).partial().strict();
export const vcsProjectMappingSchema = z.object({projectIds:z.array(idSchema).max(1000)}).strict();
export const vcsJobKindSchema = z.enum(['check','sync']);
export const vcsJobStatusSchema = z.enum(['queued','running','retrying','completed','failed']);
const date = z.string().check(offsetDateTimeCheck);
const code = z.string().nullable();
const job = z.object({
  kind:vcsJobKindSchema,
  status:vcsJobStatusSchema,
  error:code,
  updatedAt:date,
});
export const vcsConnectionSchema = z.object({
  id:idSchema,name:nameSchema,provider:vcsProviderSchema,baseUrl:url,publicUrl:url,
  publicUrlOverride:url.nullable(),smartCommits:z.boolean(),ciHistoryDays:vcsCiHistoryDaysSchema,
  apiTokenConfigured:z.boolean(),webhookSecretConfigured:z.boolean(),webhookPath:z.string(),
  jobs:z.array(job),
});
export const vcsRepositorySchema = z.object({
  id:idSchema,externalId:z.string(),name:z.string(),path:z.string(),url:url.nullable(),
  projectIds:z.array(idSchema),
});
export const vcsDeliverySchema = z.object({
  id:idSchema,deliveryKey:z.string(),receivedAt:date,
  status:z.enum(['queued','processed','ignored','failed']),error:code,
});

export type VcsConnection = z.infer<typeof vcsConnectionSchema>;
export type VcsRepositorySummary = z.infer<typeof vcsRepositorySchema>;
export type VcsDeliverySummary = z.infer<typeof vcsDeliverySchema>;
export type VcsJobKind = z.infer<typeof vcsJobKindSchema>;
export type VcsJobStatus = z.infer<typeof vcsJobStatusSchema>;
export * from './development';
