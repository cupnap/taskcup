import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {offsetDateTimeCheck} from '../../validation';
import { idSchema } from '../../common';
import { vcsProviderSchema } from './provider';

const repository = z.object({id:idSchema,name:z.string(),provider:taskcupUnion([vcsProviderSchema,z.literal('jira')])});
const linked = z.object({ id:idSchema,url:z.string().nullable(),repository });
const time = z.string().check(offsetDateTimeCheck).nullable();
export const vcsRequestStatusSchema = z.enum(['open','draft','merged','closed','declined']);
export const vcsDevelopmentKindSchema = z.enum(['branch','commit','request']);
export const vcsBranchSchema = linked.extend({kind:z.literal('branch'),name:z.string()});
export const vcsCommitSchema = linked.extend({
  kind:z.literal('commit'),sha:z.string(),message:z.string(),author:z.string().nullable(),createdAt:time,
});
export const vcsRequestSchema = linked.extend({
  kind:z.literal('request'),number:z.string(),title:z.string(),status:vcsRequestStatusSchema,author:z.string().nullable(),
  updatedAt:time,reviewers:z.array(z.string()),
});
export const vcsDevelopmentItemSchema = z.discriminatedUnion('kind',[vcsBranchSchema,vcsCommitSchema,vcsRequestSchema]);
const recent = <T extends z.ZodTypeAny>(items:T) => z.object({
  total:taskcupNumber().int().nonnegative(),items:z.array(items),nextCursor:z.string().nullable(),
});
export const vcsDevelopmentSchema = z.object({
  branches:z.array(vcsBranchSchema),
  branchTotal:taskcupNumber().int().nonnegative(),
  branchCursor:z.string().nullable(),
  commits:recent(vcsCommitSchema),
  pullRequests:recent(vcsRequestSchema),
  createBranches:z.array(z.object({repository,url:z.string(),name:z.string()})),
});

export type VcsDevelopment = z.infer<typeof vcsDevelopmentSchema>;
export type VcsDevelopmentKind = z.infer<typeof vcsDevelopmentKindSchema>;
export type VcsDevelopmentItem = z.infer<typeof vcsDevelopmentItemSchema>;
