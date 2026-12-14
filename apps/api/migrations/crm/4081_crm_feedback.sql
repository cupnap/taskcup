ALTER TABLE crm_connections ADD COLUMN authorization_required boolean NOT NULL DEFAULT false,
  ADD COLUMN import_changes boolean NOT NULL DEFAULT false;

ALTER TABLE crm_records ADD COLUMN target_issue_id uuid,
  ADD COLUMN remote_missing boolean NOT NULL DEFAULT false,
  ADD COLUMN last_received_status_at timestamptz;

CREATE TABLE crm_feedback (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id uuid NOT NULL REFERENCES crm_records(id) ON DELETE CASCADE,
  event_id text NOT NULL,
  delivery_revision integer NOT NULL,
  actor_id uuid NOT NULL,
  token_id uuid,
  oauth_client_id uuid,
  occurred_at timestamptz NOT NULL,
  status text,
  comment_external_id text,
  comment_body text,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  UNIQUE (record_id,event_id)
);

CREATE INDEX crm_feedback_retention ON crm_feedback(created_at,id);

CREATE TABLE crm_feedback_comments (
  record_id uuid NOT NULL REFERENCES crm_records(id) ON DELETE CASCADE,
  external_id text NOT NULL,
  local_id uuid NOT NULL,
  PRIMARY KEY (record_id,external_id),
  UNIQUE (record_id,local_id)
);
