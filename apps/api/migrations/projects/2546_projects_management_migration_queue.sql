CREATE SEQUENCE project_management_migration_dispatch_seq;

CREATE TABLE project_management_migration_owners (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  last_dispatch bigint NOT NULL DEFAULT 0
);
CREATE INDEX project_management_migration_dispatch_order ON project_management_migration_owners(last_dispatch,project_id);

INSERT INTO project_management_migration_owners(project_id)
  SELECT DISTINCT project_id FROM project_management_migrations;
