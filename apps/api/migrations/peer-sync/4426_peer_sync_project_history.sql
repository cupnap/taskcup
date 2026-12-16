ALTER TABLE issue_history ADD COLUMN external_author text;
CREATE TABLE peer_project_history_reads (
  site_id uuid PRIMARY KEY REFERENCES peer_project_passes ON DELETE CASCADE,
  issues jsonb NOT NULL,
  cursor text
);
CREATE TABLE peer_project_history_stage (
  site_id uuid NOT NULL REFERENCES peer_project_history_reads ON DELETE CASCADE,
  history_id uuid NOT NULL,
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  field text NOT NULL,
  remote_field text NOT NULL,
  actor_id uuid NOT NULL REFERENCES users,
  external_author text,
  happened_at timestamptz NOT NULL,
  before_value jsonb,
  after_value jsonb,
  PRIMARY KEY(site_id,history_id)
);
CREATE TABLE peer_project_history_origins (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  history_id uuid NOT NULL REFERENCES issue_history ON DELETE CASCADE,
  PRIMARY KEY(binding_id,history_id)
);
CREATE INDEX peer_project_history_origin_row ON peer_project_history_origins(history_id);
