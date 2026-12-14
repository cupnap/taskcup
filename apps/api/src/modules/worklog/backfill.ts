import {registerBackfill} from '../../core';
import {entryProjectsBackfill, issueTotalsBackfill} from './read-model';

registerBackfill({
  name: entryProjectsBackfill,
  touches: ['worklog_entries'],
  async fill(client, after, size) {
    const {rows} = await client.query<{id: string}>(
      `SELECT id FROM worklog_entries
       WHERE id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         AND id IS DISTINCT FROM $1 AND project_id IS NULL
       ORDER BY id LIMIT $2 FOR NO KEY UPDATE`,
      [after, size],
    );
    if (rows.length) await client.query(
      `UPDATE worklog_entries w SET project_id=i.project_id
       FROM issues i WHERE i.id=w.issue_id AND w.id=ANY($1::uuid[])`,
      [rows.map(({id}) => id)],
    );
    return {lastId: rows.at(-1)?.id ?? null, count: rows.length};
  },
});

registerBackfill({
  name: issueTotalsBackfill,
  touches: ['issues', 'worklog_subtask_totals'],
  async fill(client, after, size) {
    const {rows} = await client.query<{id: string}>(
      `SELECT id FROM issues
       WHERE id>=coalesce($1::uuid,'00000000-0000-0000-0000-000000000000')
         AND id IS DISTINCT FROM $1 AND NOT worklog_spent_initialized
       ORDER BY id LIMIT $2 FOR NO KEY UPDATE`,
      [after, size],
    );
    // The entry and estimate triggers serialize on the issue lock acquired above.
    // Read their committed values in a new snapshot after acquiring the lock.
    // The issue trigger adds just this portion's changes to the parent rollups.
    if (rows.length) await client.query(
      `WITH spent AS (
         SELECT issue_id,sum(seconds) AS seconds FROM worklog_entries
         WHERE issue_id=ANY($1::uuid[]) GROUP BY issue_id
       )
       UPDATE issues i SET worklog_spent_initialized=true,
         worklog_original=e.original_seconds,worklog_remaining=e.remaining_seconds,worklog_spent=s.seconds
       FROM unnest($1::uuid[]) batch(id)
       LEFT JOIN worklog_estimates e ON e.issue_id=batch.id
       LEFT JOIN spent s ON s.issue_id=batch.id
       WHERE i.id=batch.id`,
      [rows.map(({id}) => id)],
    );
    return {lastId: rows.at(-1)?.id ?? null, count: rows.length};
  },
});
