CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_dispatch_lane_ready ON mail_delivery(mail_delivery_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address),available_at)
  WHERE state IN ('queued','retry');
