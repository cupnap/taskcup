CREATE TABLE issue_hierarchy_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users,
  version integer NOT NULL UNIQUE CHECK (version > 1),
  value_ids uuid[] NOT NULL,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0,
  total integer NOT NULL CHECK (total >= 0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX issue_hierarchy_transfer_active ON issue_hierarchy_transfers((true)) WHERE state<>'completed';
