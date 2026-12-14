ALTER TABLE notifications
  ADD COLUMN has_comment_changes boolean NOT NULL DEFAULT false,
  ADD COLUMN last_read_at timestamptz;

ALTER TABLE notification_changes ADD COLUMN delivered_at timestamptz;
ALTER TABLE notification_changes ALTER COLUMN delivered_at SET DEFAULT clock_timestamp();

INSERT INTO core_backfills(name,completed_at) VALUES
  ('comment.notification_delivery',CASE WHEN NOT EXISTS (SELECT FROM notification_changes) THEN now() END),
  ('comment.notification_groups',CASE WHEN NOT EXISTS (SELECT FROM notifications) THEN now() END);

INSERT INTO core_backfills(name,constraint_relation,constraint_name,required_column,waits_for)
VALUES ('comment.require_notification_delivery','notification_changes','notification_changes_delivered_at_required',
  'delivered_at','comment.notification_delivery');
