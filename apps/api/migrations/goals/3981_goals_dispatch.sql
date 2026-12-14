CREATE SEQUENCE goal_schedule_dispatch;
CREATE TABLE goal_schedule_owners (
  actor_id uuid PRIMARY KEY,
  last_dispatch bigint NOT NULL
);
DROP INDEX goal_schedule_ready;
ALTER TABLE goal_schedule_jobs DROP COLUMN last_batch_at;
CREATE INDEX goal_schedule_ready ON goal_schedule_jobs(ready_at,created_at,id) WHERE state IN ('queued','running');
