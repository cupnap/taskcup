CREATE TABLE ai_draft_confirmations (
  job_id uuid PRIMARY KEY REFERENCES ai_jobs ON DELETE CASCADE,
  confirmed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
