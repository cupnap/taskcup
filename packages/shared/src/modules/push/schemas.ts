import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck, urlCheck} from '../../validation';
import {idSchema} from '../../common';
import {localeSchema} from '../localization/schemas';
import {notificationKinds} from '../notification/schemas';

export const pushKindsSchema = z.array(z.enum(notificationKinds)).max(notificationKinds.length)
  .refine(kinds=>new Set(kinds).size===kinds.length);
const publicKey = z.string().regex(/^[A-Za-z0-9_-]{87}$/);
const pushVersion = taskcupNumber().int().min(1).max(2147483647);
export const pushRegistrationSchema = z.object({
  endpoint:z.string().max(2048).check(urlCheck).startsWith('https://').refine(endpoint=>!endpoint.includes('#')),
  p256dh:publicKey,
  auth:z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  kinds:pushKindsSchema,
  userId:idSchema.optional(),
  replace:z.object({id:idSchema,version:pushVersion}).strict().optional(),
}).strict();
export const pushUpdateSchema = z.object({
  version:pushVersion,
  kinds:pushKindsSchema,
}).strict();
export const pushDeviceSchema = z.object({
  id:idSchema, version:pushUpdateSchema.shape.version, kinds:pushKindsSchema,
  currentSession:z.boolean(), createdAt:z.string().check(dateTimeCheck),
});
export const pushConfigurationSchema = z.object({publicKey,devices:z.array(pushDeviceSchema)});

export type PushRegistration = z.infer<typeof pushRegistrationSchema>;
export type PushUpdate = z.infer<typeof pushUpdateSchema>;
export type PushDevice = z.infer<typeof pushDeviceSchema>;
export type PushConfiguration = z.infer<typeof pushConfigurationSchema>;

export const pushDeliveryDetailsSchema = z.object({
  actor:z.string().nullable(),key:z.string().nullable(),title:z.string(),kind:z.enum(notificationKinds),
  href:z.string(),topic:z.string().regex(/^[A-Za-z0-9_-]{32}$/),
}).strict();
export type PushDeliveryDetails = z.infer<typeof pushDeliveryDetailsSchema>;

const providerName = z.string().trim().toLowerCase().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
  .refine(host => !/(?:^|\.)(?:localhost|local|internal|lan|corp|home|test|invalid|example|onion|arpa|alt)$/.test(host));
const seconds = taskcupNumber().int().min(60).max(7*86400);
export const pushPolicySchema = z.object({
  version:pushVersion,ttlSeconds:seconds,maxAgeSeconds:seconds,
  additionalHosts:z.array(providerName).max(30).refine(hosts => new Set(hosts).size===hosts.length),
}).strict().refine(policy => policy.maxAgeSeconds>=policy.ttlSeconds,{path:['maxAgeSeconds']});
export type PushPolicy = z.infer<typeof pushPolicySchema>;

export const offlineLeaseQuerySchema = z.object({
  issues:taskcupPipeline(taskcupPipeline(z.string().max(749).optional().transform(value=>value ? value.split(',') : []))
    .pipe(z.array(idSchema).max(20))),
  creation:z.literal('1').optional(),
}).strict();
const offlineIssueSchema = z.object({
  id:idSchema,key:z.string(),title:z.string(),status:z.string(),description:z.string(),
  projectId:idSchema.optional(),hierarchyLevel:taskcupNumber().int().optional(),
});
export const offlineLeaseSchema = z.object({
  userId:idSchema,expiresAt:z.string().check(dateTimeCheck).nullable(), issueIds:z.array(idSchema),
  issues:z.array(offlineIssueSchema),
  language:localeSchema,theme:z.enum(['light','dark','system']),
  creationProjectIds:z.array(idSchema).optional(),
});
export type OfflineIssue = z.infer<typeof offlineIssueSchema>;
export type OfflineLease = z.infer<typeof offlineLeaseSchema>;
