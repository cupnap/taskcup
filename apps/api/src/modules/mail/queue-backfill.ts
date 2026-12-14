import {registerBackfill} from '../../core';
import {mailQueueOwnersBackfill} from './delivery-claims';

// Only letters queued before the owner column are waiting without an owner, and an id never changes, so a
// cursor over the legacy-owner index (3489) visits each of them once whatever snapshots are open.
export const mailQueueOwnerFillSql = (after: boolean) => `SELECT id FROM mail_delivery
  WHERE state IN ('queued','retry') AND queue_owner IS NULL${after ? ' AND id>$2' : ''}
  ORDER BY id LIMIT $1 FOR NO KEY UPDATE`;

// Without statistics for the new column the planner would sort every unfilled letter on each portion.
export const mailQueueOwnerFillPlan = (on: boolean) =>
  `SELECT set_config('enable_bitmapscan','${on ? 'on' : 'off'}',true),set_config('enable_sort','${on ? 'on' : 'off'}',true)`;

// Rewriting queue_owner fires the owner trigger, and the statement trigger records the owner's head.
registerBackfill({
  name: mailQueueOwnersBackfill,
  touches: ['mail_delivery', 'mail_delivery_queue_heads'],
  async fill(client, after, size) {
    await client.query(mailQueueOwnerFillPlan(false));
    const {rows} = await client.query<{id: string}>(mailQueueOwnerFillSql(after !== null), after === null ? [size] : [size, after]);
    await client.query(mailQueueOwnerFillPlan(true));
    if (rows.length) await client.query(
      'UPDATE mail_delivery SET queue_owner=NULL WHERE id=ANY($1::uuid[]) AND queue_owner IS NULL',
      [rows.map(({id}) => id)],
    );
    return {lastId: rows.at(-1)?.id ?? null, count: rows.length};
  },
});
