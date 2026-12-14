import {registerBackfill} from '../../core/backfills';
import {commentSearchBackfill} from '../../core/comment-audience';

registerBackfill({
  name: commentSearchBackfill,
  touches: ['query_documents'],
  locksIssues: true,
  async fill(client, after, size) {
    // Lock the issue before its comments, so a move or audience edit cannot
    // leave the projection behind its source. Writes maintain it by trigger.
    const {rows} = await client.query<{id: string}>(`
      WITH batch AS MATERIALIZED (
        SELECT id,issue_id FROM issue_comments
        WHERE visibility_kind<>'public' AND ($1::uuid IS NULL OR id>$1)
        ORDER BY id LIMIT $2
      ), parents AS MATERIALIZED (
        SELECT i.id,i.project_id FROM issues i JOIN (SELECT DISTINCT issue_id FROM batch) b ON b.issue_id=i.id
        ORDER BY i.id FOR SHARE OF i
      ), audiences AS MATERIALIZED (
        SELECT c.id,c.visibility_kind,c.visibility_target,p.project_id FROM parents p
        JOIN batch b ON b.issue_id=p.id JOIN issue_comments c ON c.id=b.id AND c.issue_id=p.id
        WHERE c.visibility_kind<>'public' ORDER BY c.id FOR SHARE OF c
      ), filled AS (
        UPDATE query_documents d SET visibility_kind=a.visibility_kind,
          visibility_target=a.visibility_target,visibility_project_id=a.project_id
        FROM audiences a WHERE d.is_comment AND d.source_id=a.id AND
          (d.visibility_kind,d.visibility_target,d.visibility_project_id)
            IS DISTINCT FROM (a.visibility_kind,a.visibility_target,a.project_id)
      )
      SELECT id FROM batch ORDER BY id`, [after,size]);
    return {lastId:rows.at(-1)?.id ?? null,count:rows.length};
  },
});
