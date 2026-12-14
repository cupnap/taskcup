import { taskcupPipeline } from '../../validation-pipeline';
import { taskcupUnion } from '../../validation-union';
import { taskcupNumber } from '../../validation-number';
import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import {dateTimeCheck, optionalWithoutDefault} from '../../validation';
import { idSchema, nameSchema, pageResultSchema, pageSchema, searchPageSchema } from '../../common';
import { permissionPrincipalSchema } from '../permissions/schemas';
import { webhookPauseReasonSchema } from '../webhook/schemas';
import {eventPreferences, extendedNotificationKinds, notificationKinds, notificationRuleKindSchema, type NotificationRuleKind} from './kinds';
export {extendedNotificationKinds, notificationKinds, notificationRuleKindSchema, type NotificationRuleKind} from './kinds';
export * from './helper-schemas';

const fixedRecipients = ['watchers', 'assignee', 'author', 'mentioned', 'projectLead', 'componentLead', 'currentUser', 'boardMembers', 'releaseApprovers'] as const;
export const notificationRecipientKinds = [...fixedRecipients, 'role', 'group', 'user', 'userField', 'groupField'] as const;
export const isSprintNotification = (kind: NotificationKind) => kind === 'sprintStarted' || kind === 'sprintCompleted';
export function isReleaseNotification(kind: NotificationKind) {
  return kind === 'versionReleased' || kind === 'versionApprovalRequested';
}
export function notificationRecipientsFor(kind: NotificationKind) {
  return notificationRecipientKinds.filter(recipient => {
    if (['role', 'group', 'user', 'projectLead', 'currentUser'].includes(recipient)) return true;
    if (isSprintNotification(kind)) return recipient === 'boardMembers';
    if (isReleaseNotification(kind)) return recipient === 'releaseApprovers';
    return recipient !== 'boardMembers' && recipient !== 'releaseApprovers';
  });
}
export const notificationRecipientSchema = taskcupUnion([
  z.enum(fixedRecipients),
  permissionPrincipalSchema.refine((token) => /^(role|group|user):/.test(token)),
  taskcupPipeline(z.string().transform((token, ctx) => {
    const [kind, value, extra] = token.split(':');
    const id = idSchema.safeParse(value);
    if ((kind !== 'userField' && kind !== 'groupField') || !id.success || extra !== undefined) {
      ctx.addIssue({code: 'custom', message: 'Expected a user or group custom field recipient', continue: true});
      return z.NEVER;
    }
    return `${kind}:${id.data.toLowerCase()}`;
  })),
]);
const schemeRules = taskcupRecord(notificationRuleKindSchema, taskcupPipeline(z.array(notificationRecipientSchema).max(1000)
  .transform((values) => [...new Set(values)])))
  .refine((rules) => Object.keys(rules).length > 0, 'At least one event is required')
  .superRefine((rules, ctx) => {
    for (const [kind, recipients] of Object.entries(rules)) {
      const allowed = notificationRecipientsFor(kind.startsWith('custom:') ? 'customEvent' : kind as NotificationKind);
      if (recipients?.some(token => !allowed.some(recipient => token.split(':')[0] === recipient)))
        ctx.addIssue({code: 'custom', path: [kind], message: 'Invalid recipients for this event'});
    }
  });
export const notificationSchemeCopySchema = z.object({sourceId: idSchema, name: nameSchema}).strict();
export const notificationSchemeAssignmentSchema = z.object({schemeId: idSchema, projectVersion:taskcupNumber().int().positive().optional()}).strict();
export const notificationSchemePatchSchema = z.object({
  version: taskcupNumber().int().positive(),
  rules: schemeRules,
}).strict();
export const projectNotificationSchemePatchSchema = notificationSchemePatchSchema.extend({
  schemeId: idSchema,
  projectVersion: taskcupNumber().int().positive(),
});
export const notificationDirectoryKindSchema = z.enum(['roles', 'groups', 'users']);
export const notificationFieldRecipientKindSchema = z.enum(['userField', 'groupField']);

const eventDescription = z.string().trim().max(2000).regex(/^[^\0\p{Cs}]*$/u);
export const notificationCustomEventCreateSchema = z.object({
  name: nameSchema.regex(/^[^\r\n\p{Cs}]*$/u), description: eventDescription.default(''),
}).strict();
export const notificationCustomEventPatchSchema = notificationCustomEventCreateSchema.partial().extend({
  description: optionalWithoutDefault(notificationCustomEventCreateSchema.shape.description),
  version: taskcupNumber().int().positive(), archived: z.boolean().optional(),
}).refine(({name, description, archived}) => name !== undefined || description !== undefined || archived !== undefined);
export const notificationCustomEventSchema = notificationCustomEventCreateSchema.extend({
  id: idSchema, version: taskcupNumber().int().positive(), archived: z.boolean(),
});
export type NotificationCustomEvent = z.infer<typeof notificationCustomEventSchema>;

export type NotificationKind = z.infer<ReturnType<typeof eventPreferences.keyof>>;
export type NotificationRules = Record<NotificationKind, string[]> & Partial<Record<`custom:${string}`, string[]>>;
export type NotificationScheme = {
  id: string; name: string; version: number; rules: NotificationRules; recipientNames: Record<string, string>;
  ruleFallbacks?: Partial<Record<NotificationKind, NotificationKind>>;
};
export type ProjectNotificationScheme = {scheme: NotificationScheme; projectVersion: number; customized: boolean};

export const notificationPreferencesSchema = z.object({
  events: eventPreferences,
  muteOwnActions: z.boolean(),
}).strict();

export const defaultNotificationPreferences: NotificationPreferences = {
  events: {
    created: true, assigned: true, statusChanged: true, commented: true, updated: true, mentioned: true,
    sprintStarted: true, sprintCompleted: true, versionReleased: true, versionApprovalRequested: true,
    ...Object.fromEntries(extendedNotificationKinds.map(kind => [kind, true])) as Record<typeof extendedNotificationKinds[number], boolean>,
  },
  muteOwnActions: true,
};

export const notificationListSchema = pageSchema.extend({
  unread: taskcupPipeline(z.enum(['true', 'false']).transform((value) => value === 'true')).optional(),
});

export const notificationChangeSchema = z.object({
  kind: eventPreferences.keyof(),
  fields: z.array(z.string()).optional(),
  fieldNames: taskcupRecord(z.string(), z.string()).optional(),
  commentId: idSchema.optional(),
  customEventId: idSchema.optional(),
  customEventName: z.string().optional(),
  count: taskcupNumber().int().min(2).optional(),
});
const notificationDisplayChangeSchema = notificationChangeSchema.extend({
  kind:z.enum([...notificationKinds,'commentReacted']),
});
export const notificationSchema = z.object({
  id: idSchema,
  createdAt: z.string().check(dateTimeCheck),
  read: z.boolean(),
  issue: z.object({key: z.string(), title: z.string(), deleted: z.literal(true).optional()}).nullable(),
  systemNotice: z.string().optional(),
  exportJob: z.object({downloadUrl: z.string().nullable()}).optional(),
  accessRequest: z.object({
    kind: z.enum(['review','approved','declined']), projectId: idSchema.optional(), issueKey: z.string().optional(),
  }).optional(),
  sprint: z.object({id: idSchema, name: z.string(), boardId: idSchema, projectId: idSchema}).optional(),
  release: z.object({id: idSchema, name: z.string(), projectId: idSchema}).optional(),
  webhook: z.object({
    id: idSchema.optional(), name: z.string().optional(), projectId: idSchema.nullable().optional(), reason: webhookPauseReasonSchema,
  }).optional(),
  actor: z.object({id: idSchema, name: z.string()}).nullable(),
  changes: z.array(notificationDisplayChangeSchema).max(5),
  moreChanges: taskcupNumber().int().positive().optional(),
});

export type NotificationPreferences = z.infer<typeof notificationPreferencesSchema>;
export type NotificationChange = z.infer<typeof notificationChangeSchema>;
export type Notification = z.infer<typeof notificationSchema>;
export type NotificationDisplayChange = Notification['changes'][number];

export function notificationRuleKey(change: NotificationChange): NotificationRuleKind {
  return change.kind === 'customEvent' && change.customEventId ? `custom:${change.customEventId}` : change.kind;
}

export { addedMentionIds, addedMentionReferences, mentionKey, mentionRanges, mentionToken, type IssueMention } from './mentions';

const mentionId = taskcupPipeline(idSchema.transform((value) => value.toLowerCase()));
const draftIssueContext = {parentId: mentionId.optional(), assigneeId: mentionId.optional()};
export const issueMentionSearchSchema = searchPageSchema.extend({
  includeTeams: taskcupPipeline(z.enum(['true','false']).transform(value => value === 'true')).optional(),
});
export const draftIssueMentionSearchSchema = issueMentionSearchSchema.extend(draftIssueContext);
const mentionEntry = z.object({id:idSchema,name:z.string(),kind:z.literal('team').optional()}).strict();
export const issueMentionPageSchema = pageResultSchema(mentionEntry);
export const issueMentionResolvedSchema = z.object({items:z.array(mentionEntry)}).strict();
const mentionReferences = z.object({
  // The longest Markdown editor can fit 512 canonical mention tokens.
  ids: taskcupPipeline(z.array(mentionId).min(1).max(512).transform(ids => [...new Set(ids)])).optional(),
  teamIds: taskcupPipeline(z.array(mentionId).min(1).max(512).transform(ids => [...new Set(ids)])).optional(),
}).strict();
const hasReferences = ({ids,teamIds}: z.output<typeof mentionReferences>) => {
  const count = (ids?.length ?? 0) + (teamIds?.length ?? 0);
  return count > 0 && count <= 512;
};
export const issueMentionResolveSchema = mentionReferences.refine(hasReferences);
export const draftIssueMentionResolveSchema = mentionReferences.extend(draftIssueContext).refine(hasReferences);
