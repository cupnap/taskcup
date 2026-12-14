ALTER TABLE project_management_migrations
  ADD COLUMN attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN ready_at timestamptz NOT NULL DEFAULT now();
DROP INDEX project_management_migrations_ready;
CREATE INDEX project_management_migrations_ready ON project_management_migrations(ready_at,created_at,id)
  WHERE state IN ('queued','running');
