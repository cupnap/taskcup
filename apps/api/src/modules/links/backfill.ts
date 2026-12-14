import {registerBackfill} from '../../core';

export const remoteCountsBackfill = 'links.remote_counts';

// Marking a link counted fires links_issue_counts, which adds it to its issue. Issues are locked before
// their links, in the order the issue and link APIs use, so a concurrent edit waits instead of deadlocking.
registerBackfill({
  name: remoteCountsBackfill,
  touches: ['issues', 'issue_remote_links'],
  async fill(client, after, size) {
    const {rows} = await client.query<{id: string; issueId: string}>(
      `SELECT id,issue_id AS "issueId" FROM issue_remote_links
       WHERE NOT counted AND id>coalesce($1::uuid,'00000000-0000-0000-0000-000000000000') ORDER BY id LIMIT $2`,
      [after, size]);
    const ids = rows.map(({id}) => id);
    if (ids.length) {
      await client.query('SELECT FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [[...new Set(rows.map(({issueId}) => issueId))]]);
      await client.query('UPDATE issue_remote_links SET counted=true WHERE id=ANY($1::uuid[]) AND NOT counted', [ids]);
    }
    return {lastId: ids.at(-1) ?? null, count: ids.length};
  },
});
