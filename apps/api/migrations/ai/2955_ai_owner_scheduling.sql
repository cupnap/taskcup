CREATE SEQUENCE ai_job_dispatch_order;
CREATE TABLE ai_job_owners (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  last_dispatch bigint NOT NULL DEFAULT 0
);
INSERT INTO ai_job_owners(user_id)
SELECT DISTINCT user_id FROM ai_jobs
WHERE user_id IS NOT NULL AND status IN ('queued','running','sending');

DROP INDEX ai_jobs_user_pending;
CREATE INDEX ai_jobs_user_pending ON ai_jobs(user_id,available_at,id)
  WHERE status IN ('queued','running','sending');
