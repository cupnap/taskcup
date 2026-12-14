import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, pageResultSchema} from '../../common';
import {onboardingStep, siteText, siteVersionSchema} from './validation';

const mediaId = taskcupPipeline(idSchema.transform(id => id.toLowerCase()));
const roleId = taskcupUnion([idSchema, z.enum(['admin','member','viewer'])]);
const uniqueIds = <T extends z.ZodType<string>>(id: T) => taskcupPipeline(z.array(id).min(1).max(30)
  .transform(ids => ids.map(value => value.toLowerCase())))
  .refine(ids => new Set(ids).size === ids.length);
export const onboardingAudienceSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('everyone')}).strict(),
  z.object({kind:z.literal('group'),ids:uniqueIds(idSchema)}).strict(),
  z.object({kind:z.literal('role'),ids:uniqueIds(roleId)}).strict(),
]);
export const onboardingCampaignSchema = z.object({
  name: siteText(120),
  audience: onboardingAudienceSchema,
  steps: z.array(onboardingStep.extend({imageId:mediaId.optional(),videoId:mediaId.optional()})).min(1).max(3),
}).strict();
const revision = {revision:siteVersionSchema};
export const onboardingEditSchema = onboardingCampaignSchema.extend(revision);
export const onboardingPublicationSchema = z.object({...revision,published:z.boolean()}).strict();
export const onboardingProgressSchema = z.object({
  ...revision,status:z.enum(['started','completed','skipped']),
}).strict();
export const onboardingRecordSchema = onboardingEditSchema.extend({
  id:idSchema,
  publishedRevision:siteVersionSchema.nullable(),
  metrics:z.object({started:taskcupNumber().int().nonnegative(),completed:taskcupNumber().int().nonnegative(),skipped:taskcupNumber().int().nonnegative()}),
});
export const onboardingPageSchema = pageResultSchema(onboardingRecordSchema);
const contentTypes = ['image/png','image/jpeg','image/webp','video/mp4','video/webm'] as const;
export const onboardingMediaSchema = z.object({
  id:idSchema,contentType:z.enum(contentTypes),size:taskcupNumber().int().positive(),name:siteText(180),
});
export const onboardingMediaPageSchema = pageResultSchema(onboardingMediaSchema);
export const onboardingAudienceOptionsSchema = z.object({
  groups:pageResultSchema(z.object({id:idSchema,name:z.string()})),
  roles:z.array(z.object({id:roleId,name:z.string()})),
});
export const onboardingAssignmentSchema = onboardingCampaignSchema.pick({steps:true}).extend({id:idSchema,...revision}).nullable();
export const onboardingAssetLimit = 16 * 1024 * 1024;
export type OnboardingCampaign = z.infer<typeof onboardingCampaignSchema>;
export type OnboardingRecord = z.infer<typeof onboardingRecordSchema>;
export type OnboardingAssignment = z.infer<typeof onboardingAssignmentSchema>;
export type OnboardingMedia = z.infer<typeof onboardingMediaSchema>;
export type OnboardingAudienceOptions = z.infer<typeof onboardingAudienceOptionsSchema>;
