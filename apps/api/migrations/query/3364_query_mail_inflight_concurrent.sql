CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_dispatch_owner_inflight ON mail_delivery(mail_delivery_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address),(coalesce(notice_owner_id,bulk_project_id,user_id)),lease_until)
  INCLUDE (claim_worker_id) WHERE state IN ('preparing','sending');
