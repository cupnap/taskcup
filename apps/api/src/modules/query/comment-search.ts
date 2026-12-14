import {effectiveCommentKey} from '../../core/comment-audience';

export function searchableComment(alias:string,project = `${alias}.visibility_project_id`,audiences = 'query_comment_audience') {
  const kind = `${alias}.visibility_kind`;
  const target = `${alias}.visibility_target`;
  return `CASE WHEN ${kind}='public' THEN true ELSE (
    ${project},${effectiveCommentKey(kind,target)}
  ) IN (SELECT project_id,restriction FROM ${audiences}) END`;
}

// Seek through the partial index in portions. With stale statistics an
// unbounded ordered scan can turn into a sort of the entire comment table.
export const liveRestrictedComments = `
  WITH RECURSIVE pages(ids) AS (
    SELECT ARRAY(
      SELECT id FROM issue_comments WHERE visibility_kind<>'public' ORDER BY id LIMIT 512
    )
    UNION ALL
    SELECT next.ids FROM pages
    CROSS JOIN LATERAL (
      SELECT ARRAY(
        SELECT id FROM issue_comments WHERE visibility_kind<>'public' AND id>pages.ids[cardinality(pages.ids)]
        ORDER BY id LIMIT 512
      ) AS ids OFFSET 0
    ) next WHERE cardinality(pages.ids)=512 AND cardinality(next.ids)>0
  )
  SELECT c.issue_id,c.visibility_kind,c.visibility_target,i.project_id
  FROM pages CROSS JOIN LATERAL unnest(pages.ids) AS keys(id)
  CROSS JOIN LATERAL (
    SELECT issue_id,visibility_kind,visibility_target FROM issue_comments WHERE id=keys.id OFFSET 0
  ) c
  CROSS JOIN LATERAL (SELECT project_id FROM issues WHERE id=c.issue_id OFFSET 0) i`;

export function restrictedCommentIssueIds(audience: string, live?:string) {
  if (live) return `SELECT c.issue_id FROM ${live} c WHERE ${searchableComment('c','c.project_id',audience)}`;
  return `
    SELECT d.issue_id FROM query_documents d
    WHERE d.is_comment AND d.visibility_kind<>'public' AND ${searchableComment('d',undefined,audience)}`;
}
