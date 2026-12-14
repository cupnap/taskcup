import {z} from 'zod';
import {idSchema, pageSchema} from '../../common';

const safeString = (max: number) => z.string().max(max).regex(/^[^\0\p{Cs}]*$/u);
const shortText = (max: number) => safeString(max).min(1).refine((value) => value.trim().length > 0);
const entityKey = (max: number) => shortText(max).refine((value) => !/[\u0000-\u001f\u007f]/u.test(value));
export const entityPropertyKeySchema = entityKey(255)
  .refine((value) => value !== '.' && value !== '..' && new TextEncoder().encode(value).length <= 255);
export const entityPropertyKeyResponseSchema = z.object({key: entityPropertyKeySchema}).strict();
export type EntityPropertyValue = null | boolean | number | string | EntityPropertyValue[] | {
  [key: string]: EntityPropertyValue;
};

function isPropertyValue(value: unknown): value is EntityPropertyValue {
  const pending = [{value, depth: 0}];
  for (let entry = pending.pop(); entry; entry = pending.pop()) {
    const {value: item, depth} = entry;
    if (depth > 128) return false;
    if (item === null || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (typeof item === 'string' && !/[\0\p{Cs}]/u.test(item)) continue;
    if (typeof item !== 'object') return false;
    // PostgreSQL JSONB rejects null code points and unmatched surrogates in keys.
    for (const [key, child] of Object.entries(item)) {
      if (/[\0\p{Cs}]/u.test(key)) return false;
      pending.push({value: child as unknown, depth: depth + 1});
    }
  }
  return true;
}

export const entityPropertyValueSchema = z.custom<EntityPropertyValue>(isPropertyValue)
  .describe('JSON property value, at most 32768 UTF-8 bytes.');
export const entityPropertyResponseSchema = entityPropertyKeyResponseSchema.extend({value: entityPropertyValueSchema});

export const remoteGlobalIdSchema = entityKey(255);
const remoteUrl = shortText(2048).refine((value) => {
  if (!/^https?:\/\//i.test(value) || /[\u0000-\u0020\u007f\\]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}, 'Provide an HTTP or HTTPS link without credentials');

const icon = z.object({
  title: safeString(255).nullish(),
  url16x16: remoteUrl.nullish(),
  link: remoteUrl.nullish(),
}).strict();
export const issueRemoteLinkInputSchema = z.object({
  globalId: remoteGlobalIdSchema.nullish(),
  application: z.object({name: safeString(255).nullish(), type: safeString(255).nullish()}).strict().nullish(),
  relationship: safeString(255).nullish(),
  object: z.object({
    url: remoteUrl,
    title: shortText(255),
    summary: safeString(2000).nullish(),
    icon: icon.nullish(),
    status: z.object({resolved: z.boolean().nullish(), icon: icon.nullish()}).strict().nullish(),
  }).strict(),
}).strict();

export const issueRemoteLinkSchema = issueRemoteLinkInputSchema.extend({
  id: idSchema,peer:z.object({key:safeString(266),title:safeString(255),status:safeString(255).nullable()}).optional(),
});
export const issueRemoteLinkQuerySchema = pageSchema.extend({globalId: remoteGlobalIdSchema.optional()});
export const issueRemoteLinkDeleteQuerySchema = z.object({globalId: remoteGlobalIdSchema}).strict();
export type IssueRemoteLink = z.infer<typeof issueRemoteLinkSchema>;
export type IssueRemoteLinkInput = z.infer<typeof issueRemoteLinkInputSchema>;
