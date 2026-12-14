CREATE TABLE issue_attachments (
  id uuid PRIMARY KEY,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users,
  name varchar(255) NOT NULL CHECK (length(name) > 0),
  content_type text NOT NULL,
  size integer NOT NULL CHECK (size >= 0),
  preview boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX issue_attachments_page ON issue_attachments(issue_id,created_at DESC,id DESC);
