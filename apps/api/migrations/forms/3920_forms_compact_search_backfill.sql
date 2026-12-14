INSERT INTO core_backfills(name,completed_at)
SELECT 'forms.compact_counts',CASE WHEN EXISTS (SELECT FROM issue_forms) THEN NULL ELSE now() END;
