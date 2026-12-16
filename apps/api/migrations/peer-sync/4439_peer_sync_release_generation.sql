-- The issue stays manager-only while the worker checks the receipts of this opening.
ALTER TABLE peer_project_issue_access ADD COLUMN releasing uuid,
  ADD COLUMN release_after timestamptz;
CREATE INDEX peer_project_releasing ON peer_project_issue_access(binding_id) WHERE releasing IS NOT NULL;
