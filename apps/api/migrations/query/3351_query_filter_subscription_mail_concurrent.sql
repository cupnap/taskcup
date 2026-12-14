CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_notice_owner_active ON mail_delivery(notice_owner_id,state,id)
  WHERE notice_owner_id IS NOT NULL AND state IN ('queued','retry','preparing','sending');
