CREATE TABLE issue_config_migrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id uuid NOT NULL REFERENCES users,
  project_ids uuid[] NOT NULL,
  type_project_ids uuid[] NOT NULL,
  source_ids uuid[] NOT NULL,
  value_ids uuid[] NOT NULL,
  moves jsonb NOT NULL,
  event jsonb NOT NULL,
  step integer NOT NULL DEFAULT 0,
  cursor uuid,
  processed integer NOT NULL DEFAULT 0,
  total integer NOT NULL CHECK (total > 0),
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  attempts integer NOT NULL DEFAULT 0,
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  ready_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX issue_config_migrations_ready ON issue_config_migrations(ready_at, created_at, id)
  WHERE state IN ('queued','running');
CREATE INDEX issue_config_migrations_active ON issue_config_migrations USING gin
  (project_ids, type_project_ids, source_ids, value_ids) WHERE state <> 'completed';

-- Include deleted issues, whose catalogue references must also be migrated.
CREATE INDEX issue_config_migrate_type ON issues(type_id,id);
CREATE INDEX issue_config_migrate_priority ON issues(priority_id,project_id,id);
