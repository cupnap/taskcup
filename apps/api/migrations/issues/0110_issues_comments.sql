CREATE TABLE issue_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users,
  body text NOT NULL CHECK (length(btrim(body)) > 0 AND length(body) <= 20000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  edited_at timestamptz
);
CREATE INDEX issue_comments_page ON issue_comments(issue_id,created_at DESC,id DESC);
