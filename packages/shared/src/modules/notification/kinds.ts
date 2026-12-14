import { taskcupUnion } from '../../validation-union';
import {z} from 'zod';
import {idSchema} from '../../common';

export const extendedNotificationKinds = [
  'resolved', 'closed', 'reopened', 'deleted', 'moved', 'commentEdited', 'commentDeleted',
  'worklogCreated', 'worklogUpdated', 'worklogDeleted', 'customEvent',
] as const;

const extendedEventPreferences = Object.fromEntries(extendedNotificationKinds.map(kind => [kind, z.boolean().default(true)])) as
  Record<typeof extendedNotificationKinds[number], z.ZodDefault<z.ZodBoolean>>;

export const eventPreferences = z.object({
  created: z.boolean(),
  assigned: z.boolean(),
  statusChanged: z.boolean(),
  commented: z.boolean(),
  updated: z.boolean(),
  mentioned: z.boolean(),
  sprintStarted: z.boolean().default(true),
  sprintCompleted: z.boolean().default(true),
  versionReleased: z.boolean().default(true),
  versionApprovalRequested: z.boolean().default(true),
  ...extendedEventPreferences,
}).strict();

export const notificationKinds = eventPreferences.keyof().options;

const customRule = z.string().refine((key): key is `custom:${string}` => key.startsWith('custom:') &&
  idSchema.safeParse(key.slice('custom:'.length)).success && key === key.toLowerCase());
export const notificationRuleKindSchema = taskcupUnion([eventPreferences.keyof(), customRule]);
export type NotificationRuleKind = z.infer<typeof notificationRuleKindSchema>;
