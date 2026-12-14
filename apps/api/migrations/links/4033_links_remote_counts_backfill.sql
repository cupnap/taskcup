-- Remote links that predate 4030 enter the issue link counts through the background fill links.remote_counts.
INSERT INTO core_backfills(name,completed_at)
SELECT 'links.remote_counts',CASE WHEN EXISTS (SELECT FROM issue_remote_links WHERE NOT counted) THEN NULL ELSE now() END;
