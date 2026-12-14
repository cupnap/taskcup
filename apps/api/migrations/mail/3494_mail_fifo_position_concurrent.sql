CREATE INDEX CONCURRENTLY IF NOT EXISTS mail_delivery_queue_heads_fifo ON mail_delivery_queue_heads(lane,coalesce(due_since,ready_at),queue_owner) WHERE ready_at IS NOT NULL;
