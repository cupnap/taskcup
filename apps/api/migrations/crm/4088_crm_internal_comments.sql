ALTER TABLE crm_feedback ADD COLUMN comment_internal boolean NOT NULL DEFAULT false;

CREATE TABLE crm_internal_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users(id),
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX crm_internal_comments_page ON crm_internal_comments(issue_id,created_at DESC,id DESC);
