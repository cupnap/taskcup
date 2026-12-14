CREATE TABLE workflow_approval_roster_fills (
  id uuid PRIMARY KEY REFERENCES workflow_approval_rounds ON DELETE CASCADE,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  event jsonb NOT NULL DEFAULT '{}',
  moves jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  attempts integer NOT NULL DEFAULT 0,
  processed integer NOT NULL DEFAULT 0,
  error_code text,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX workflow_approval_roster_fills_ready ON workflow_approval_roster_fills(ready_at,created_at,id)
  WHERE state IN ('queued','running');
