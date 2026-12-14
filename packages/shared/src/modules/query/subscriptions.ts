import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import {z} from 'zod';
import {dateTimeCheck} from '../../validation';
import {idSchema} from '../../common';
import {timeZoneSchema} from '../identity/schemas';

const timeZone = taskcupPipeline(z.string().trim().pipe(timeZoneSchema));
const wallTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const atTime = {time:wallTime, timeZone};
export const filterSubscriptionScheduleSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('interval'), minutes:taskcupNumber().int().min(1).max(1440),timeZone:timeZone.optional()}).strict(),
  z.object({kind:z.literal('daily'), ...atTime}).strict(),
  z.object({kind:z.literal('weekly'), ...atTime, days:z.array(taskcupNumber().int().min(1).max(7)).min(1).max(7)
    .refine(days => new Set(days).size === days.length)}).strict(),
  z.object({kind:z.literal('monthly'), ...atTime, day:taskcupUnion([z.literal('last'),taskcupNumber().int().min(1).max(31)])}).strict(),
  z.object({kind:z.literal('cron'), timeZone, expression:z.string().trim().min(1).max(128)}).strict(),
]);
export const filterSubscriptionRecipientSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('personal')}).strict(),
  z.object({kind:z.literal('group'), id:idSchema}).strict(),
]);
export const filterSubscriptionCreateSchema = z.object({
  recipient:filterSubscriptionRecipientSchema, schedule:filterSubscriptionScheduleSchema, onlyWhenResults:z.boolean(),
}).strict();
export const filterSubscriptionVersionSchema = z.object({version:taskcupNumber().int().min(1).max(2147483647)}).strict();
export const filterSubscriptionUpdateSchema = filterSubscriptionCreateSchema.partial().extend(filterSubscriptionVersionSchema.shape)
  .refine(({recipient,schedule,onlyWhenResults}) => recipient !== undefined || schedule !== undefined || onlyWhenResults !== undefined);
export const filterSubscriptionPauseReasonSchema = z.enum(['filter-access','recipient-access','invalid-schedule','unsubscribed']);
export const filterSubscriptionSchema = filterSubscriptionCreateSchema.extend({
  id:idSchema, version:filterSubscriptionVersionSchema.shape.version, groupName:z.string().nullable(),
  pauseReason:filterSubscriptionPauseReasonSchema.nullable(),
  nextRunAt:z.string().check(dateTimeCheck).nullable(), lastRunAt:z.string().check(dateTimeCheck).nullable(),
});
export const ownedFilterSubscriptionSchema = filterSubscriptionSchema.extend({
  filterId:idSchema, filterName:z.string().nullable(),
});
export const receivedFilterSubscriptionSchema = z.object({
  id:idSchema, filterName:z.string(), groupName:z.string(), optedOut:z.boolean(),
}).strict();
export const filterSubscriptionSettingsSchema = filterSubscriptionVersionSchema.extend({
  minIntervalMinutes:taskcupNumber().int().min(1).max(1440),
  maxPerOwner:taskcupNumber().int().min(1).max(10000),
});
export const filterSubscriptionRunSchema = z.object({runId:idSchema}).strict();
export const filterSubscriptionOperationSchema = z.enum(['created','updated','deleted','run-requested','paused','resumed']);
export type FilterSubscriptionSchedule = z.infer<typeof filterSubscriptionScheduleSchema>;
export type FilterSubscriptionRecipient = z.infer<typeof filterSubscriptionRecipientSchema>;
export type FilterSubscriptionInput = z.infer<typeof filterSubscriptionCreateSchema>;
export type FilterSubscriptionUpdate = z.infer<typeof filterSubscriptionUpdateSchema>;
export type FilterSubscription = z.infer<typeof filterSubscriptionSchema>;
export type FilterSubscriptionSettings = z.infer<typeof filterSubscriptionSettingsSchema>;
export type FilterSubscriptionPauseReason = z.infer<typeof filterSubscriptionPauseReasonSchema>;
export type OwnedFilterSubscription = z.infer<typeof ownedFilterSubscriptionSchema>;
export type ReceivedFilterSubscription = z.infer<typeof receivedFilterSubscriptionSchema>;
