CREATE INDEX CONCURRENTLY IF NOT EXISTS issues_extras_epic_name_order ON issues(epic_name DESC NULLS LAST,start_date DESC NULLS LAST,id DESC)
  WHERE deleted_at IS NULL;
