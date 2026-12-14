CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_delivery_dispatch_leases ON mail_delivery(queue_owner,mail_queue_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address),lease_until)
  INCLUDE (claim_worker_id) WHERE state IN ('preparing','sending');
