CREATE TABLE release_version_transfers (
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
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE UNIQUE INDEX release_transfers_source ON release_version_transfers(source_id) WHERE state<>'completed';
CREATE INDEX release_transfers_target ON release_version_transfers(target_id) WHERE state<>'completed';
CREATE INDEX release_transfers_ready ON release_version_transfers(ready_at,created_at,id) WHERE state IN ('queued','running');
CREATE UNIQUE INDEX release_transfers_kanban_project ON release_version_transfers(project_id)
  WHERE state<>'completed' AND event->'payload'->>'operation'='kanbanRelease';
