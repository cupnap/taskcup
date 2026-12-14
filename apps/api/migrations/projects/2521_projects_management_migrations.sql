CREATE TABLE project_management_migrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  target_project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  actor_id uuid REFERENCES users ON DELETE SET NULL,
  credential jsonb NOT NULL,
  type_mappings jsonb NOT NULL,
  security_mappings jsonb NOT NULL,
  last_number integer NOT NULL DEFAULT 0,
  snapshot_last_number integer NOT NULL,
  processed integer NOT NULL DEFAULT 0,
  total integer NOT NULL,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','running','completed','failed')),
  error_code text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (project_id<>target_project_id)
);
CREATE INDEX project_management_migrations_ready ON project_management_migrations(created_at,id) WHERE state IN ('queued','running');
CREATE UNIQUE INDEX project_management_migrations_one_active ON project_management_migrations(project_id) WHERE state IN ('queued','running');
CREATE INDEX project_management_migrations_list ON project_management_migrations(project_id,created_at DESC,id);
CREATE INDEX project_management_migrations_target ON project_management_migrations(target_project_id);
