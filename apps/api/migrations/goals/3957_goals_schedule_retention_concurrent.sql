CREATE INDEX CONCURRENTLY IF NOT EXISTS goal_schedule_job_retention ON goal_schedule_jobs(created_at,id) WHERE state IN ('completed','failed');
