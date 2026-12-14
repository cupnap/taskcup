CREATE INDEX CONCURRENTLY IF NOT EXISTS bulk_task_dead_letter_idx ON outbox_dead_letters ((payload->>'taskId'))
  WHERE type='bulk.completed';
