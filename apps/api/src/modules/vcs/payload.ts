import { z } from 'zod';
import {taskcupPipeline, taskcupNumber,offsetDateTimeCheck} from '@taskcup/shared';
import type { VcsConnectionConfig } from './connections';
import { nativeRecordSchema, providerText } from './ci';

const text = (max:number, multiline=false) => taskcupPipeline(z.string().transform(value=>providerText(value,max,multiline)));
const identifier = z.string().min(1).max(1024).regex(/^[^\0\p{Cs}]*$/u);
const url = z.string().min(1).max(8192).regex(/^[^\0\p{Cs}]*$/u).nullable();
const at = z.string().check(offsetDateTimeCheck).refine(value => !value.startsWith('0000')).nullable();
export const providerRepositorySchema = z.object({
  externalId:identifier,name:text(1024),path:identifier,url,
});
const pusher = z.object({id:identifier,login:text(512).nullable(),email:text(512).nullable()});
export const branchSchema = z.object({
  kind:z.literal('branch'),name:identifier,url,deleted:z.boolean(),at:at.optional(),
});
const sha = z.string().regex(/^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/);
export const commitSchema = z.object({
  kind:z.literal('commit'),sha,
  message:text(262144,true),url,author:text(1024).nullable(),authorEmail:text(512).nullable(),
  authorId:identifier.nullable().optional(),at,branch:identifier.nullable(),
});
export const requestSchema = z.object({
  kind:z.literal('request'),externalId:identifier,title:text(8192),description:text(262144,true).nullable(),
  url,sourceBranch:identifier.nullable(),status:z.enum(['open','draft','merged','closed','declined']),
  author:text(1024).nullable(),reviewers:z.array(text(1024)).max(200),updatedAt:at,
});
export const deliverySchema = z.object({
  repository:providerRepositorySchema,
  pusher:pusher.nullable(),
  devops:z.array(nativeRecordSchema).max(100).optional(),
  knownRepository:z.literal(true).optional(),
  ranges:z.array(z.object({branch:identifier,before:sha.nullable(),after:sha,count:taskcupNumber().int().positive().safe().optional()})).max(100).optional(),
  items:z.array(z.discriminatedUnion('kind',[branchSchema,commitSchema,requestSchema])).max(4096),
});

export function providerLink(config:VcsConnectionConfig, value:string | null) {
  if (!value) return null;
  try {
    const link = new URL(value);
    const origin = new URL(config.baseUrl).origin;
    if (link.username || link.password || !['https:','http:'].includes(link.protocol)) throw Error();
    if (link.origin===origin || link.origin===new URL(config.publicUrl).origin)
      return link.href;
  } catch {
    // Do not reflect URLs from a webhook or an API response in diagnostics.
  }
  return null;
}
