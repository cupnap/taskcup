CREATE TABLE peer_sync_field_origins (
  history_id uuid PRIMARY KEY REFERENCES issue_history(id) ON DELETE CASCADE,
  source_id uuid NOT NULL,
  updated_at_ms bigint NOT NULL,
  submillisecond integer NOT NULL CHECK (submillisecond BETWEEN 0 AND 999)
);

ALTER TABLE issue_comments ADD COLUMN redacted_source_at timestamptz;
