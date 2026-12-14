import {commentVisibilitySchema, type CommentVisibility} from '@taskcup/shared';
import {commentAudienceCte,commentEventAudienceSql,commentEventSnapshotSql,commentProjectKeys,missingCommentGroup} from '../../core/comment-audience';
import type {IssueConnection} from '../issues';
import {notificationCommentSql} from '../notifications';
import type {MailItem} from './enqueue';

type CommentMailItem = MailItem & {commentId:string; issueId:string};

export const isCommentMail = (item: MailItem): item is CommentMailItem => Boolean(item.commentId && item.issueId);

export async function visibleMailComments(client:IssueConnection, items:CommentMailItem[], userId:string) {
  if (!items.length) return [];
  // An email generated for a public event cannot turn into a private thread as it waits in the queue.
  const input = items.map(({commentId,issueId,kind,commentAccess,commentNextAccess}) => ({commentId,issueId,kind,commentAccess,commentNextAccess}));
  const removed = "(item.value->>'kind'='commentDeleted')";
  const keys = commentProjectKeys('i.project_id');
  const {rows} = await client.query<{position:number}>(`
    WITH items AS MATERIALIZED (SELECT * FROM jsonb_array_elements($1::jsonb) WITH ORDINALITY item(value,ordinality)),
    ${commentAudienceCte('$2',"SELECT DISTINCT i.project_id FROM issues i JOIN items ON i.id=(items.value->>'issueId')::uuid")}
    SELECT item.ordinality::int-1 AS position FROM items item
    JOIN issues i ON i.id=(item.value->>'issueId')::uuid
    LEFT JOIN issue_comments c ON c.id=(item.value->>'commentId')::uuid AND c.issue_id=(item.value->>'issueId')::uuid
    WHERE ${commentEventAudienceSql('i.id',"(item.value->>'commentId')::uuid","(item.value->'commentAccess')",removed,keys)}
      AND ${commentEventSnapshotSql("(item.value->'commentNextAccess')",keys)}
      AND (${removed} OR c.visibility_kind='public' OR item.value ?| ARRAY['commentAccess','commentNextAccess'])`,
  [JSON.stringify(input),userId]);
  return rows.map(({position}) => items[position]!);
}

const hasRestrictedComment = (item:string, delivery:string) => `${item} ? 'commentId' AND (
  ${item} ? 'commentAccess' OR ${item} ? 'commentNextAccess' OR EXISTS (
    SELECT FROM issue_comments c WHERE c.id=(${item}->>'commentId')::uuid AND c.issue_id=${delivery}.issue_id
      AND c.visibility_kind<>'public'
  ) OR EXISTS (
    SELECT FROM comment_activity_audiences a WHERE a.comment_id=(${item}->>'commentId')::uuid
      AND a.issue_id=${delivery}.issue_id AND a.kind='deleted'
  )
)`;

export const privateMailContext = (delivery: string) => `EXISTS (
  SELECT FROM jsonb_array_elements(${delivery}.items) item WHERE ${hasRestrictedComment('item',delivery)}
)`;

const sameAudience = (snapshot:string) => `(${snapshot} IS NULL OR (
  ${snapshot}->>'kind'=c.visibility_kind AND (${snapshot}->>'target') IS NOT DISTINCT FROM c.visibility_target
  AND ${snapshot}->>'projectId'=i.project_id::text
))`;

export async function mailReplyAudience(client:IssueConnection, ids:string[], issueId:string, personId:string):
  Promise<{visibility?:CommentVisibility}|null> {
  const keys = '(SELECT keys FROM comment_audience)';
  const orphaned = missingCommentGroup('c.visibility_kind','c.visibility_target');
  const {rows} = await client.query<{type:string|null;id:string|null;allowed:boolean|null}>(`
    WITH ${commentAudienceCte('$3','SELECT project_id FROM issues WHERE id=$2')}
    SELECT CASE WHEN ${orphaned} THEN 'role' ELSE c.visibility_kind END AS type,
      CASE WHEN ${orphaned} THEN 'admin' ELSE c.visibility_target END AS id,
      d.issue_id=$2 AND c.visibility_kind<>'public' AND item ?| ARRAY['commentAccess','commentNextAccess']
        AND ${notificationCommentSql("c.id","d.issue_id","$3","(item->'commentAccess')","(item->'commentNextAccess')",keys)}
        AND ${sameAudience("(item->'commentAccess')")} AND ${sameAudience("(item->'commentNextAccess')")} AS allowed
    FROM mail_delivery d
    CROSS JOIN LATERAL jsonb_array_elements(d.items) item
    LEFT JOIN issue_comments c ON c.id=(item->>'commentId')::uuid AND c.issue_id=d.issue_id
    LEFT JOIN issues i ON i.id=d.issue_id AND i.deleted_at IS NULL
    WHERE d.id=ANY($1::uuid[]) AND ${hasRestrictedComment('item','d')}`,[ids,issueId,personId]);
  const first = rows[0];
  if (!first) return {};
  if (rows.some(({allowed,type,id}) => allowed !== true || type !== first.type || id !== first.id)) return null;
  const visibility = commentVisibilitySchema.safeParse(first.id ? {type:first.type,id:first.id} : {type:first.type});
  return visibility.success ? {visibility:visibility.data} : null;
}
