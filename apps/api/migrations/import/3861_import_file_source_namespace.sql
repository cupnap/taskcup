ALTER TABLE import_jobs ADD COLUMN source_namespace text;
ALTER TABLE import_job_matches ADD COLUMN effects_skipped boolean NOT NULL DEFAULT false;
