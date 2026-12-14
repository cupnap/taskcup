-- Existing issues reach the compact rows through the background backfill registered by the query module.
-- Until it completes, searches, participants and board counters read the issue heap.
INSERT INTO core_backfills(name,completed_at)
SELECT 'query.compact_issue_rows',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END
ON CONFLICT (name) DO UPDATE SET last_id=NULL,completed_at=excluded.completed_at;
