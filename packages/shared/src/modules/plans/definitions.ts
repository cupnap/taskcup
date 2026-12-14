import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {nameSchema} from '../../common';
import {startDateSchema} from '../issue-extras/schemas';

export const planVersionSchema = taskcupNumber().int().min(1).max(2147483646);
export const planNameSchema = nameSchema.regex(/^[^\p{Cs}]*$/u);
export const planNamedSchema = z.object({name: planNameSchema}).strict();
export const planTargetDatesSchema = z.object({start: startDateSchema, end: startDateSchema}).strict();

export const planViewKindSchema = z.enum(['timeline','list','dependencies','program','summary','capacity','releases']);
const planBuiltInGrouping = z.enum([
  'none','team','sprint','release','assignee','project','status','type','priority','component','labels','hierarchy',
]);
export type PlanCustomGrouping = `cf[${string}]`;
export const planCustomGroupingSchema = taskcupPipeline(z.string()
  .regex(/^cf\[[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\]$/)
  .transform(value => value as PlanCustomGrouping));
export const planGroupingSchema = taskcupUnion([planBuiltInGrouping,planCustomGroupingSchema]);
export type PlanGrouping = z.infer<typeof planGroupingSchema>;
export const planViewSettingsSchema = z.object({
  kind: planViewKindSchema, groupBy: planGroupingSchema, colorBy: planGroupingSchema,
  rollups: z.boolean(), showCompleted: z.boolean(),
}).strict();
