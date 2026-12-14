import { z } from 'zod';
import { idSchema, type ApiErrorBody } from './schemas';
import type { DeliveredEvent } from './events';

export const subscriptionSchema = z.object({ projectId: idSchema }).strict();
export const bulkTaskSubscriptionSchema = z.object({taskId:idSchema}).strict();
export const reportSubscriptionSchema = subscriptionSchema.extend({reportId: idSchema}).strict();
export type SubscriptionReply = { ok: true } | ApiErrorBody;
export interface ProjectClientEvents {
  'user.subscribe': (reply: (result: SubscriptionReply) => void) => void;
  'project.subscribe': (
    scope: z.infer<typeof subscriptionSchema>,
    reply: (result: SubscriptionReply) => void,
  ) => void;
  'bulk.task.subscribe': (
    scope:z.infer<typeof bulkTaskSubscriptionSchema>,
    reply:(result:SubscriptionReply) => void,
  ) => void;
  'report.subscribe': (
    scope: z.infer<typeof reportSubscriptionSchema> | null,
    reply: (result: SubscriptionReply) => void,
  ) => void;
}
export interface ProjectServerEvents {
  'project.event': (event: DeliveredEvent) => void;
  'identity.preferences.changed': () => void;
  'notification.changed': () => void;
  'bulk.task.changed': () => void;
  'report.filters.changed': (reportId: string) => void;
}
