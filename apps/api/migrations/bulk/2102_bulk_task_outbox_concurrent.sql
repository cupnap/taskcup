CREATE INDEX CONCURRENTLY IF NOT EXISTS bulk_task_outbox_idx ON outbox_events ((payload->>'taskId'))
  WHERE type='bulk.completed';
