CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_access_request ON notifications(access_request_id) WHERE access_request_id IS NOT NULL;
