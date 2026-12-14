CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_by_checklist_due_dates ON issues USING gin(checklist_due_dates)
  WHERE deleted_at IS NULL AND checklist_due_dates IS NOT NULL;
