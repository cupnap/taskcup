CREATE INDEX CONCURRENTLY IF NOT EXISTS vcs_items_ci_commit_order ON vcs_items(repository_id,happened_at,id)
  WHERE kind='commit' AND NOT deleted AND cardinality(issue_keys)>0;
