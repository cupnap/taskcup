import type {Transaction} from '../../core';

export async function scrubPurgedIssueWebhookBodies({client}: Transaction, issueIds: readonly string[]) {
  // Match the claim and completion lock order. Past slices may include other
  // issues, but the stored wire bodies cannot safely be kept after a purge.
  await client.query(
    `SELECT s.id FROM webhook_subscriptions s WHERE s.id IN (
      SELECT d.subscription_id FROM webhook_deliveries d WHERE d.issue_ids && $1::uuid[]
    ) ORDER BY s.id FOR UPDATE`,[issueIds],
  );
  await client.query(
    `UPDATE webhook_attempts a SET request_body=NULL,response_body=NULL
     FROM webhook_deliveries d
     WHERE a.delivery_id=d.id AND d.issue_ids && $1::uuid[]
       AND (a.request_body IS NOT NULL OR a.response_body IS NOT NULL)`,[issueIds],
  );
}
