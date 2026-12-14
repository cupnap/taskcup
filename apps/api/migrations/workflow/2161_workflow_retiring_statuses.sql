ALTER TABLE issue_statuses
  ADD COLUMN retiring boolean NOT NULL DEFAULT false,
  ADD COLUMN active_workflow_name text GENERATED ALWAYS AS (CASE WHEN NOT retiring THEN name END) STORED,
  DROP CONSTRAINT workflow_unique_status_name,
  ADD CONSTRAINT workflow_unique_status_name UNIQUE(project_id,active_workflow_name) DEFERRABLE INITIALLY IMMEDIATE;
