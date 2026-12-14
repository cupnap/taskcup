CREATE TABLE mail_bulk_projections (
  source_id uuid NOT NULL,
  event_id uuid NOT NULL,
  mail jsonb,
  staged_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (source_id,event_id)
);
CREATE INDEX mail_bulk_projections_age ON mail_bulk_projections(staged_at,source_id,event_id);
