import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {idSchema, pageResultSchema, pageSchema} from '../../common';
import {issueRemoteLinkSchema} from '../issue-extras/entity-schemas';
import {externalEmbed, externalLinkPreviewSchema} from './preview';

export * from './feeds';
export * from './preview';

export const externalLinkUrlSchema = z.string().trim().max(2048).refine(value => {
  if (!/^https?:\/\//i.test(value) || /[\p{Cc}\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Use an HTTP or HTTPS URL without embedded credentials');

export function isFigmaDesign(value: string) {
  return externalEmbed(value)?.provider === 'figma';
}

export const externalLinkKindSchema = z.enum(['link', 'page', 'design']);
export const externalLinkDisplaySchema = z.enum(['url', 'inline', 'card', 'embed']);
const fields = z.object({
  url: externalLinkUrlSchema,
  title: z.string().trim().min(1).max(255).regex(/^[^\p{Cc}]+$/u),
  summary: z.string().max(2000).nullable().optional(),
  kind: externalLinkKindSchema.default('link'),
  display: externalLinkDisplaySchema.default('card'),
}).strict();

const validDesign = (link: {kind: string; url: string}) => link.kind !== 'design' || isFigmaDesign(link.url);
const invalidDesign = {message: 'Use a Figma design URL', path: ['url']};
export const externalLinkCreateSchema = fields.refine(validDesign, invalidDesign);
export const externalLinkUpdateSchema = fields.extend({version: taskcupNumber().int().min(1).max(2147483647)})
  .refine(validDesign, invalidDesign);
export const externalLinkRemovalSchema = z.object({
  version: taskcupPipeline(taskcupPipeline(z.string().regex(/^[0-9]{1,10}$/).transform(Number)).pipe(taskcupNumber().int().min(1).max(2147483647))),
}).strict();
export const externalLinkListSchema = pageSchema.extend({kind: z.enum(['related', ...externalLinkKindSchema.options]).optional()});
export const externalLinkSchema = fields.extend({
  id: idSchema, version: taskcupNumber().int().positive(), preview: externalLinkPreviewSchema.nullable().optional(),
  peer: issueRemoteLinkSchema.shape.peer,
});
export const externalLinkPageSchema = pageResultSchema(externalLinkSchema);

export type ExternalLink = z.infer<typeof externalLinkSchema>;
export type ExternalLinkCreate = z.infer<typeof externalLinkCreateSchema>;
export type ExternalLinkUpdate = z.infer<typeof externalLinkUpdateSchema>;
export type ExternalLinkList = z.infer<typeof externalLinkListSchema>;
