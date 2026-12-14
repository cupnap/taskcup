ALTER TABLE import_job_matches ADD COLUMN issue_updated_at timestamptz;

CREATE TABLE import_keyed_effects (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  fingerprint text NOT NULL,
  PRIMARY KEY (issue_id,fingerprint)
);
