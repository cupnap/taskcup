import type {PoolClient} from 'pg';
import {registerBackfill} from '../../core';

export const issueSubstringsBackfill = 'query.issue_substrings';
export const statusCategoryDatesBackfill = 'query.status_category_dates';
export const previousLoginBackfill = 'query.previous_login';
export const commentActivityBackfill = 'query.comment_activity';

const firstId = "'00000000-0000-0000-0000-000000000000'";

registerBackfill({
  name: commentActivityBackfill,
  touches: ['query_comment_activity'],
  async fill(client, after, size) {
    const {rows: [progress]} = await client.query<{last_id: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT id,issue_id,author_id,created_at FROM issue_comments
         WHERE id>=coalesce($1::uuid,${firstId}) AND id IS DISTINCT FROM $1
         ORDER BY id LIMIT $2 FOR SHARE
       ), copied AS (
         INSERT INTO query_comment_activity(comment_id,kind,issue_id,actor_id,created_at)
         SELECT id,'created',issue_id,author_id,created_at FROM batch
         ON CONFLICT (comment_id,kind) DO NOTHING
       )
       SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last_id,count(*)::int AS count FROM batch`,
      [after,size],
    );
    return {lastId: progress!.last_id, count: progress!.count};
  },
});

registerBackfill({
  name: issueSubstringsBackfill,
  touches: ['query_issue_substrings'],
  locksIssues: true,
  async fill(client, after, size) {
    const {rows: [batch]} = await client.query<{last_id: string | null; count: number}>(
      `WITH batch AS MATERIALIZED (
         SELECT i.id,lower(i.title) AS title,lower(i.description) AS description
         FROM issues i WHERE i.id>=coalesce($1::uuid,${firstId}) AND i.id IS DISTINCT FROM $1
           AND NOT EXISTS (SELECT FROM query_issue_substrings p WHERE p.issue_id=i.id)
         ORDER BY i.id LIMIT $2 FOR SHARE OF i
       ), copied AS (
         INSERT INTO query_issue_substrings(issue_id,title,description) SELECT id,title,description FROM batch
         ON CONFLICT (issue_id) DO UPDATE SET title=excluded.title,description=excluded.description RETURNING issue_id
       )
       SELECT (SELECT id FROM batch ORDER BY id DESC LIMIT 1) AS last_id,(SELECT count(*) FROM copied)::int AS count`,
      [after, size],
    );
    return {lastId: batch!.last_id, count: batch!.count};
  },
});

async function lockBatch(
  client: PoolClient, after: string | null, size: number, table: 'issues' | 'sessions', pending: string,
) {
  const {rows} = await client.query<{id: string}>(
    `SELECT id FROM ${table} WHERE id>=coalesce($1::uuid,${firstId}) AND id IS DISTINCT FROM $1 AND ${pending}
     ORDER BY id LIMIT $2 FOR NO KEY UPDATE`,
    [after, size],
  );
  const ids = rows.map(({id}) => id);
  return {ids, lastId: ids.at(-1) ?? null, count: ids.length};
}

registerBackfill({
  name: statusCategoryDatesBackfill,
  touches: ['issues'],
  async fill(client, after, size) {
    // Read history after locking the issue batch. A transition may commit its
    // history while our batch lock waits for the issue row.
    const {ids, lastId, count} = await lockBatch(client, after, size, 'issues', 'NOT query_status_dates_copied');
    if (count) await client.query(
      `UPDATE issues i SET status_category_changed_at=d.category_changed_at,query_status_entered_at=d.entered_at,
         query_status_dates_copied=true
       FROM unnest($1::uuid[]) batch(id) LEFT JOIN query_legacy_status_dates($1::uuid[]) d ON d.issue_id=batch.id
       WHERE i.id=batch.id`,
      [ids],
    );
    return {lastId, count};
  },
});

registerBackfill({
  name: previousLoginBackfill,
  touches: ['sessions'],
  async fill(client, after, size) {
    const {ids, lastId, count} = await lockBatch(client, after, size, 'sessions', 'query_legacy_login_copied IS NULL');
    if (count) await client.query(
      `UPDATE sessions s SET previous_login_at=query_previous_legacy_login(s.user_id,s.id,s.created_at),
         query_legacy_login_copied=true WHERE s.id=ANY($1::uuid[])`,
      [ids],
    );
    return {lastId, count};
  },
});

registerBackfill({
  name: 'query.previous_login_cleanup',
  requires: previousLoginBackfill,
  touches: ['query_preserved_login_times'],
  async fill(client, after, size) {
    // Wait for any in-flight session deletions to finish writing timestamps.
    await client.query('SELECT pg_advisory_xact_lock(2450,1)');
    const {rows: [batch]} = await client.query<{last_id: string | null; count: number}>(
      `WITH deleted AS (
         DELETE FROM query_preserved_login_times WHERE id IN (
           SELECT id FROM query_preserved_login_times WHERE id>=coalesce($1::uuid,${firstId}) AND id IS DISTINCT FROM $1
           ORDER BY id LIMIT $2
         ) RETURNING id
       )
       SELECT (SELECT id FROM deleted ORDER BY id DESC LIMIT 1) AS last_id,count(*)::int AS count FROM deleted`,
      [after, size],
    );
    return {lastId: batch!.last_id, count: batch!.count};
  },
});
