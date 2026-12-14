import type {Transaction} from '../../core';
import type {IssueActivity} from '../issues';

type CommentTarget={id:string;projectId:string};
type Moderation={action:'make-private'}|{action:'redact';body:string};

// Issue mutations and feedback workers share the issue lock. Restrict a public
// copy and remove its now obsolete searchable and historical text atomically.
export async function moderateCrmComment(tx:Transaction,activity:IssueActivity,actorId:string|null,issue:CommentTarget,commentId:string,
  change:Moderation,
) {
  const {client}=tx;
  if (change.action==='redact') {
    if (!await activity.redactPublicComment(tx,issue,commentId,actorId,change.body)) await client.query(`
      UPDATE crm_internal_comments SET body=$3,body_doc=NULL,body_plain=true,edited_at=clock_timestamp(),body_version=body_version+1
      WHERE issue_id=$1 AND id=$2`,[issue.id,commentId,change.body]);
    return;
  }
  await activity.rememberWithdrawnComment(tx,issue.id,commentId);
  const {rows:[note]}=await client.query<{author_id:string;was_public:boolean}>(`
      WITH removed AS (
        DELETE FROM issue_comments WHERE issue_id=$1 AND id=$2
        RETURNING id,issue_id,author_id,created_at,edited_at,body,body_doc,body_plain,body_version,visibility_kind,visibility_target,visibility_project_id
      ), made_private AS (
        INSERT INTO crm_internal_comments(id,issue_id,author_id,created_at,edited_at,body,body_doc,body_plain,body_version,
          visibility_kind,visibility_target,visibility_project_id)
        SELECT id,issue_id,author_id,created_at,edited_at,body,body_doc,body_plain,body_version+1,
          visibility_kind,visibility_target,visibility_project_id FROM removed
      )
      SELECT author_id,visibility_kind='public' AS was_public FROM removed`,[issue.id,commentId]);
  if (!note) return;
  await activity.purgeCommentBodyHistory(tx,issue.id,commentId);
  await client.query('DELETE FROM query_comment_activity WHERE comment_id=$1',[commentId]);
  const moderator=actorId??note.author_id;
  await client.query(`
    INSERT INTO query_comment_activity(comment_id,kind,issue_id,actor_id,created_at,moderated_public_withdrawal)
    VALUES($1,'deleted',$2,$3,clock_timestamp(),$4)
    ON CONFLICT(comment_id,kind) DO UPDATE SET actor_id=excluded.actor_id,created_at=excluded.created_at,
      moderated_public_withdrawal=excluded.moderated_public_withdrawal`,
  [commentId,issue.id,moderator,note.was_public]);
  if (!note.was_public) return;
  tx.publish({
    type:'issue.comment.deleted',
    payload:{projectId:issue.projectId,issueId:issue.id,commentId,actorId:moderator},
  });
}
