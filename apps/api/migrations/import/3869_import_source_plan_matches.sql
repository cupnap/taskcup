CREATE TABLE import_job_source_matches (
  job_id uuid NOT NULL REFERENCES import_jobs(id) ON DELETE CASCADE,
  match_no integer NOT NULL,
  line integer NOT NULL,
  project_id uuid NOT NULL,
  issue_id uuid NOT NULL,
  priority smallint NOT NULL,
  PRIMARY KEY (job_id,match_no)
);
