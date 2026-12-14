CREATE SEQUENCE bulk_task_dispatch_order;
CREATE TABLE bulk_task_owners (
  actor_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_dispatch bigint NOT NULL DEFAULT 0
);
INSERT INTO bulk_task_owners(actor_id)
SELECT DISTINCT actor_id FROM bulk_tasks WHERE state IN ('queued','running');

DROP INDEX bulk_tasks_ready_idx;
CREATE INDEX bulk_tasks_ready_idx ON bulk_tasks (ready_at)
  WHERE state IN ('queued','running');
CREATE INDEX bulk_tasks_active_owner_idx ON bulk_tasks (actor_id, ready_at)
  WHERE state IN ('queued','running');
CREATE INDEX bulk_tasks_expiry_idx ON bulk_tasks (updated_at,id)
  WHERE state IN ('completed','cancelled','failed');
