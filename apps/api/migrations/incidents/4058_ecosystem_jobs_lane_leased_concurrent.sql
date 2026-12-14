CREATE INDEX CONCURRENTLY IF NOT EXISTS ecosystem_jobs_lane_leased ON ecosystem_jobs(ecosystem_job_lane(kind),project_id,lease_until)
  WHERE lease_until IS NOT NULL;
