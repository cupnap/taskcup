import {registerBackfill} from '../../core/backfills';

export const notificationDeliveryBackfill = 'comment.notification_delivery';
export const notificationGroupsBackfill = 'comment.notification_groups';

registerBackfill({
  name: notificationDeliveryBackfill,
  touches: ['notification_changes'],
  async fill(client, after, size, afterUser) {
    const {rows} = await client.query<{event_id: string; user_id: string}>(`
      WITH batch AS MATERIALIZED (
        SELECT event_id,user_id FROM notification_changes
        WHERE $1::uuid IS NULL OR (event_id,user_id)>($1,$3::uuid)
        ORDER BY event_id,user_id LIMIT $2
      ), filled AS (
        UPDATE notification_changes h SET delivered_at=e.delivered_at
        FROM batch b JOIN notification_events e ON e.id=b.event_id
        WHERE (h.event_id,h.user_id)=(b.event_id,b.user_id) AND h.delivered_at IS NULL
      )
      SELECT event_id,user_id FROM batch ORDER BY event_id,user_id`, [after,size,afterUser]);
    const last = rows.at(-1);
    return {lastId:last?.event_id ?? null,lastSubId:last?.user_id,count:rows.length};
  },
});

registerBackfill({
  name: notificationGroupsBackfill,
  touches: ['notifications'],
  async fill(client, after, size) {
    const {rows} = await client.query<{id: string}>(`
      WITH batch AS MATERIALIZED (
        SELECT id FROM notifications WHERE ($1::uuid IS NULL OR id>$1)
        ORDER BY id LIMIT $2 FOR NO KEY UPDATE
      ), filled AS (
        UPDATE notifications n SET last_read_at=coalesce(n.last_read_at,n.read_at),
          has_comment_changes=(n.has_comment_changes OR source.has_comments)
        FROM batch b CROSS JOIN LATERAL (
          SELECT EXISTS (SELECT FROM notification_changes h
            WHERE h.notification_id=b.id AND jsonb_path_exists(h.changes,'$[*].commentId')) AS has_comments
        ) source WHERE n.id=b.id AND (n.last_read_at IS NULL AND n.read_at IS NOT NULL
          OR NOT n.has_comment_changes AND source.has_comments)
      )
      SELECT id FROM batch ORDER BY id`, [after,size]);
    return {lastId:rows.at(-1)?.id ?? null,count:rows.length};
  },
});
