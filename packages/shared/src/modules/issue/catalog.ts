import { z } from 'zod';
import {taskcupRecord} from '../../validation-record';
import { idSchema } from '../../common';
import {commentEventAccessSchema} from '../comment/schemas';

const read = {tokenScope: 'read', scope: 'project', roles: ['admin', 'member', 'viewer']} as const;
const write = {tokenScope: 'write', scope: 'project', roles: ['admin', 'member']} as const;
export const grants = {
  'issue.view': read,
  'issue.create': write,
  'issue.edit': write,
  'issue.delete': { audit: true, tokenScope: 'write',scope: 'project', roles: ['admin']},
  'issue.assign': write,
  'issue.assignable': write,
  'issue.transition': write,
  'issue.comment': write,
  'issue.attach': write,
  'issue.attachments.manage': {scope: 'global', sysadmin: true, audit: true, tokenScope: 'system:admin'},
} as const;

const issueEvent = z.object({projectId: idSchema, issueId: idSchema});
const issueActivity = issueEvent.extend({
  actorId: idSchema.optional(),
  mentionIds: z.array(idSchema).optional(),
  mentionTeamIds: z.array(idSchema).optional(),
});
const commentAccess = {commentAccess:commentEventAccessSchema.optional()};
const commentEvent = issueEvent.extend({commentId: idSchema, actorId: idSchema.optional(), ...commentAccess});
const attachmentEvent = issueEvent.extend({attachmentId: idSchema, actorId: idSchema.optional()});
const issueLinkEvent = issueEvent.extend({
  actorId: idSchema.optional(),
  relatedIssueIds: z.array(idSchema).optional(),
});
export const events = {
  'issue.created': issueActivity,
  'issue.updated': issueActivity.extend({
    fields: z.array(z.string()),
    fieldProjects: taskcupRecord(z.string(), z.array(idSchema)).optional(),
    worklogRecorded: z.literal(true).optional(),
    notificationTransition: z.enum(['resolved','closed','reopened']).optional(),
    archived: z.literal(true).optional(),
    movedFrom: z.object({
      projectId: idSchema, key: z.string(), securityLevelId: idSchema.nullable(),
      authorId: idSchema, assigneeId: idSchema.nullable(),
    }).optional(),
  }),
  'issue.moved': issueEvent.extend({actorId:idSchema}),
  'issue.deleted': issueEvent.extend({actorId: idSchema.optional(), notify: z.literal(false).optional()}),
  'issue.commented': issueActivity.extend({commentId: idSchema,...commentAccess}),
  'issue.comment.edited': issueActivity.extend({commentId:idSchema,...commentAccess,
    visibilityChanged:z.literal(true).optional(),commentNextAccess:commentEventAccessSchema.optional()}),
  'issue.comment.deleted': commentEvent,
  'issue.attachment.added': attachmentEvent,
  'issue.attachment.deleted': attachmentEvent.extend({attachmentIds: z.array(idSchema).min(2).max(100).optional()}),
  'issue.link.added': issueLinkEvent,
  'issue.link.deleted': issueLinkEvent,
  'issue.watch.changed': issueEvent,
};

export const publicEvents = [
  'issue.created',
  'issue.updated',
  'issue.deleted',
  'issue.commented',
  'issue.comment.edited',
  'issue.comment.deleted',
  'issue.attachment.added',
  'issue.attachment.deleted',
  'issue.link.added',
  'issue.link.deleted',
] as const satisfies readonly (keyof typeof events)[];
