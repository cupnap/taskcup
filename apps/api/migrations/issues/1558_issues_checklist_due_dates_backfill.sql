INSERT INTO core_backfills(name,completed_at)
SELECT 'issues.checklist_summary',CASE WHEN EXISTS (SELECT FROM issue_checklist_items)
  OR EXISTS (SELECT FROM issues WHERE checklist_progress IS NOT NULL) THEN NULL ELSE now() END;
