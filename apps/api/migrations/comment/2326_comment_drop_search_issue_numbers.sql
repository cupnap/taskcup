-- The compact issue rows carry the issue number (query/3610): one projection serves the comment search order.
DROP TRIGGER IF EXISTS query_truncate_issue_number ON issues;
DROP TRIGGER IF EXISTS query_sync_issue_number ON issues;
DROP FUNCTION IF EXISTS query_sync_issue_number();
DROP TABLE IF EXISTS query_issue_numbers;
DELETE FROM core_backfills WHERE name='comment.issue_numbers';
