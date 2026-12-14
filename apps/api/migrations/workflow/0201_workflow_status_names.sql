-- Validate project-wide names against the complete published set, allowing renames and swaps.
ALTER TABLE issue_statuses DROP CONSTRAINT issue_statuses_project_id_name_key,
  ADD CONSTRAINT workflow_unique_status_name UNIQUE (project_id,name) DEFERRABLE INITIALLY IMMEDIATE;
