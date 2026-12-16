ALTER TABLE issues ADD COLUMN external_author text;
ALTER TABLE issue_attachments ADD COLUMN external_author text;
ALTER TABLE peer_project_passes ADD COLUMN credential jsonb, ADD COLUMN external_author_id uuid REFERENCES users,
  ADD COLUMN source_key text, ADD COLUMN source_name text,
  ADD COLUMN next_snapshot_at timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '1 day');
