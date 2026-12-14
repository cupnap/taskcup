import {commentIssueKeys} from '../../core/comment-audience';
import type {WebhookEvent} from '@taskcup/shared';
import {commentEventAudienceSql, commentEventSnapshotSql} from '../issues';

const commentEvents = [
  'issue.commented','issue.comment.edited','issue.comment.deleted','comment.pin.changed','comment.reaction.changed',
] as const satisfies readonly WebhookEvent[];

export const commentWebhookEvent = (event:string) => commentEvents.some(type=>type===event);
export const commentWebhookEventSql = (event:string) => `${event} IN (${commentEvents.map(type=>"'"+type+"'").join(',')})`;

export function commentTargetAudienceSql(target: string, event: string, person: string,
  keys = commentIssueKeys(person,`(${target}->>'issueId')::uuid`),
) {
  return `(CASE WHEN (${target}->>'commentId') IS NULL THEN NOT coalesce(${commentWebhookEventSql(event)},false) ELSE
    ${commentEventAudienceSql(`(${target}->>'issueId')::uuid`,`(${target}->>'commentId')::uuid`,
    `${target}->'commentAccess'`,`${event}='issue.comment.deleted'`,keys)}
    AND ${commentEventSnapshotSql(`${target}->'commentNextAccess'`,keys)}
    AND ${commentEventSnapshotSql(`${target}->'commentRunAccess'`,keys)} END)`;
}

// A coalesced delivery may include repeated mutations for one comment. Their audiences all apply.
export function commentBatchTargetAudienceSql(batch:string,target:string,event:string,person:string) {
  return `(CASE WHEN (${target}->>'commentId') IS NULL THEN NOT coalesce(${commentWebhookEventSql(event)},false) ELSE NOT EXISTS (
    SELECT FROM jsonb_array_elements(${batch}) peer WHERE peer->>'commentId'=${target}->>'commentId'
      AND NOT ${commentTargetAudienceSql('peer',event,person)}
    ) END)`;
}
