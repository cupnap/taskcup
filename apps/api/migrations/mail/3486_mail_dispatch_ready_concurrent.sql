CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_delivery_dispatch_ready ON mail_delivery(queue_owner,mail_queue_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address),available_at,id)
  WHERE state IN ('queued','retry') AND available_at<'infinity';
