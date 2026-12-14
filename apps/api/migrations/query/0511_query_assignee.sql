-- WAS also includes the current assignment, even when it has never changed.
CREATE INDEX query_current_assignee ON issues(assignee_id,id)
  WHERE deleted_at IS NULL AND assignee_id IS NOT NULL;
