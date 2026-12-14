CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_checklist_progress ON issues(checklist_progress DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL AND checklist_progress IS NOT NULL;
