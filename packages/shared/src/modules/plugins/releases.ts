import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {urlCheck} from '../../validation';

export const pluginUpdateUrlSchema=z.string().check(urlCheck).max(2048).refine(raw=>{
  if (!URL.canParse(raw)) return false;
  const url=new URL(raw);
  return ['https:','http:'].includes(url.protocol) && !url.username && !url.password && !url.hash && !url.search;
});
export const pluginUpdatePublicKeySchema=z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const pluginInstallUpdateSourceSchema=z.object({
  url:pluginUpdateUrlSchema,publicKey:pluginUpdatePublicKeySchema,enabled:z.boolean(),
}).strict();
export type PluginInstallUpdateSource=z.infer<typeof pluginInstallUpdateSourceSchema>;
const revision=taskcupNumber().int().min(0).max(2147483647);
export const pluginUpdateSettingsPatchSchema=z.object({
  revision,expectedVersion:z.string().min(1).max(64),enabled:z.boolean(),
  url:pluginUpdateUrlSchema.optional(),publicKey:pluginUpdatePublicKeySchema.optional(),
}).strict();
export const pluginUpdateSettingsSchema=z.object({
  url:pluginUpdateUrlSchema.nullable(),publicKeyFingerprint:z.string().nullable(),enabled:z.boolean(),revision,
  errorCode:z.string().nullable(),lastCheckedAt:z.string().nullable(),
}).strict();
