CREATE TABLE shared_workflow_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  version integer NOT NULL DEFAULT 1,
  live jsonb NOT NULL,
  draft jsonb,
  migration_id uuid
);

ALTER TABLE workflow_schemes
  ADD COLUMN shared_scheme_id uuid REFERENCES shared_workflow_schemes ON DELETE RESTRICT,
  ADD COLUMN shared_status_ids jsonb NOT NULL DEFAULT '{}',
  ADD COLUMN shared_migration_id uuid;
CREATE INDEX workflow_projects_by_shared_scheme ON workflow_schemes(shared_scheme_id) WHERE shared_scheme_id IS NOT NULL;

CREATE TABLE shared_workflow_migrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scheme_id uuid NOT NULL,
  project_ids uuid[] NOT NULL,
  actor_id uuid NOT NULL REFERENCES users,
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
CREATE INDEX shared_workflow_migrations_ready ON shared_workflow_migrations(ready_at,created_at,id)
  WHERE state IN ('queued','running');
