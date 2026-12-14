CREATE INDEX CONCURRENTLY IF NOT EXISTS vcs_issue_links_project_code ON vcs_issue_links(matched_project_id,kind,issue_id,item_id);
