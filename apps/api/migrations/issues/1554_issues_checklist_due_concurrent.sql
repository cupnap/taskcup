CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_checklist_due ON issues(checklist_due,id)
  WHERE deleted_at IS NULL AND checklist_due IS NOT NULL;
