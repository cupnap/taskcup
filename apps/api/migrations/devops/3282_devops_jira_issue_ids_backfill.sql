INSERT INTO core_backfills(name,completed_at)
SELECT 'devops.jira_issue_ids',CASE WHEN NOT EXISTS (SELECT FROM issues) THEN now() END;
