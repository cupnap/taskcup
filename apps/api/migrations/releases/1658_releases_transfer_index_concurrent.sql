CREATE INDEX CONCURRENTLY IF NOT EXISTS release_members_by_issue_cursor ON release_issue_versions(version_id,issue_id,field);
