import {compactIssueRowsBackfill, registerBackfill} from '../../core';

const columns = ['id', 'project_id', 'author_id', 'assignee_id', 'security_level_id', 'created_at', 'deleted_at', 'type_id',
  'archived_at', 'number', 'parent_id', 'team_id', 'resolution_id', 'status_id', 'board_sprint_id', 'story_points'];

// Copies the compact search and board columns of existing issues. The issue rows stay locked FOR SHARE
// while they are copied, so a concurrent edit either commits first and is read here, or waits and then
// updates the copied row through the issue trigger.
registerBackfill({
  name: compactIssueRowsBackfill,
  touches: ['query_document_issue_rows'],
  locksIssues: true,
  async fill(client, after, size) {
    const {rows: [result]} = await client.query<{last: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT ${columns.join(',')} FROM issues WHERE id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         ORDER BY id LIMIT $2 FOR SHARE
       ), copied AS (
         INSERT INTO query_document_issue_rows(${columns.join(',')}) SELECT ${columns.join(',')} FROM batch
         ON CONFLICT (id) DO UPDATE SET ${columns.slice(1).map(column => column + '=excluded.' + column).join(',')}
         RETURNING id
       )
       SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last,(SELECT count(*) FROM copied)::int AS count`,
      [after, size],
    );
    return {lastId: result!.last, count: result!.count};
  },
});
