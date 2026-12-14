import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {offsetDateTimeCheck} from '../../validation';
import { idSchema, pageSchema } from '../../common';

export const issueAttachmentSchema = z.object({
  id: idSchema,
  issueId: idSchema,
  name: z.string(),
  contentType: z.string(),
  size: taskcupNumber().int().nonnegative(),
  preview: z.boolean(),
  thumbnailStatus: z.enum(['pending', 'ready', 'unavailable']).optional(),
  createdAt: z.string().check(offsetDateTimeCheck),
  author: z.object({id: idSchema, name: z.string()}),
});
export type IssueAttachment = z.infer<typeof issueAttachmentSchema>;

export const issueAttachmentSettingsSchema = z.object({
  enabled: z.boolean(),
  maxBytes: taskcupNumber().int().min(1).max(2147483647),
  thumbnails: z.boolean(),
  zipEnabled: z.boolean(),
}).strict();
export type IssueAttachmentSettings = z.infer<typeof issueAttachmentSettingsSchema>;

export const issueAttachmentPageSchema = pageSchema.extend({
  sort: z.enum(['newest', 'oldest', 'name', 'size']).default('newest'),
});

export const attachmentArchiveSchema = z.object({
  entries: z.array(z.object({
    name: z.string(),
    size: taskcupNumber().int().nonnegative(),
    compressedSize: taskcupNumber().int().nonnegative(),
    directory: z.boolean(),
    unsafe: z.boolean(),
  })),
  totalEntryCount: taskcupNumber().int().nonnegative(),
});
export const attachmentArchiveDetailSchema = attachmentArchiveSchema.extend({attachment: issueAttachmentSchema});
export type AttachmentArchive = z.infer<typeof attachmentArchiveSchema>;
