CREATE INDEX CONCURRENTLY IF NOT EXISTS ecosystem_jobs_lane_pending ON ecosystem_jobs(ecosystem_job_lane(kind),project_id,ready_at,id)
  WHERE finished_at IS NULL;
