CREATE TABLE query_issue_views (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  viewed_at timestamptz NOT NULL,
  PRIMARY KEY(user_id,issue_id)
);
CREATE INDEX query_issue_views_recent ON query_issue_views(user_id,viewed_at DESC,issue_id);
CREATE INDEX query_issue_views_issue ON query_issue_views(issue_id);
