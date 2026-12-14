import {registerBackfill} from '../../core';
import {lockIssueBackfillBatch} from '../issues';
import {issueCreatorBackfill} from '../query';

export const participationBackfill = 'issue-extras.participation';

registerBackfill({
  name: issueCreatorBackfill,
  touches: ['issues'],
  async fill(client, after, size) {
    const batch = await lockIssueBackfillBatch(client, after, size, 'creator_id IS NULL');
    if (batch.count) await client.query('UPDATE issues SET creator_id=author_id WHERE id=ANY($1::uuid[])', [batch.ids]);
    return batch;
  },
});

registerBackfill({
  name: participationBackfill,
  touches: ['issues'],
  async fill(client, after, size) {
    const batch = await lockIssueBackfillBatch(client, after, size, 'votes_count IS NULL OR watchers_count IS NULL');
    // A membership write that is still uncommitted must update its issue after this count is stored.
    // Take a new statement snapshot after locking issues so committed memberships are already visible.
    if (batch.count) await client.query(
      `UPDATE issues i SET
        votes_count=(SELECT count(*)::int FROM issue_votes v WHERE v.issue_id=i.id),
        watchers_count=(SELECT count(*)::int FROM issue_watchers w WHERE w.issue_id=i.id)
       WHERE i.id=ANY($1::uuid[])`, [batch.ids]);
    return batch;
  },
});
