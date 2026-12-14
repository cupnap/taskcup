CREATE TABLE customfield_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  field_id uuid NOT NULL,
  project_id uuid,
  actor_id uuid NOT NULL,
  context_id uuid,
  source_ids text[] NOT NULL DEFAULT '{}',
  delete_field boolean NOT NULL DEFAULT false,
  delete_context boolean NOT NULL DEFAULT false,
  clear_context_values boolean NOT NULL DEFAULT false,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','failed','completed')),
  processed integer NOT NULL DEFAULT 0,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX customfield_active_transfer ON customfield_transfers(field_id) WHERE state<>'completed';
CREATE INDEX customfield_ready_transfer ON customfield_transfers(created_at,id) WHERE state IN ('queued','running');

CREATE TABLE customfield_transfer_issues (
  transfer_id uuid NOT NULL REFERENCES customfield_transfers ON DELETE CASCADE,
  issue_id uuid NOT NULL,
  PRIMARY KEY (transfer_id,issue_id)
);
