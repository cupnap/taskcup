ALTER TABLE projects
  ADD COLUMN trashed_by_id uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN trash_purge_requested_at timestamptz,
  ADD CHECK (trashed_at IS NOT NULL OR (trashed_by_id IS NULL AND trash_purge_requested_at IS NULL));
CREATE INDEX projects_manual_purge ON projects(trash_purge_requested_at,id) WHERE trash_purge_requested_at IS NOT NULL;
