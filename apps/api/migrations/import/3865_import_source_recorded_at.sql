ALTER TABLE import_issue_sources ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT '-infinity';
ALTER TABLE import_issue_sources ALTER COLUMN recorded_at SET DEFAULT clock_timestamp();
