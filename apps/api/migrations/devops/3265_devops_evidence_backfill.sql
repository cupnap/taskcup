INSERT INTO core_backfills(name,completed_at)
SELECT 'devops.issue_evidence',CASE WHEN NOT EXISTS (
  SELECT FROM devops_records WHERE NOT evidence_projected
) THEN now() END;
