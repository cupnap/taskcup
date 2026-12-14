CREATE TABLE component_transfers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  source_id uuid NOT NULL,
  target_id uuid,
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
CREATE UNIQUE INDEX component_transfers_source ON component_transfers(source_id) WHERE state <> 'completed';
CREATE INDEX component_transfers_target ON component_transfers(target_id) WHERE state <> 'completed';
CREATE INDEX component_transfers_ready ON component_transfers(ready_at,created_at,id)
  WHERE state IN ('queued','running');
