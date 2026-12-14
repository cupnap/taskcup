CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_delivery_notification_batch ON mail_delivery(notification_batch_id)
  WHERE state='queued' AND notification_batch_id IS NOT NULL;
