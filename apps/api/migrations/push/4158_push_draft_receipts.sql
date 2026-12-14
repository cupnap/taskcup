CREATE TABLE push_draft_receipts (
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  draft_id uuid NOT NULL,
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  issue_id uuid REFERENCES issues ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(user_id,draft_id)
);
CREATE INDEX push_draft_receipts_by_expiry ON push_draft_receipts(created_at,user_id,draft_id) WHERE issue_id IS NULL;
CREATE INDEX push_draft_receipts_by_issue ON push_draft_receipts(issue_id) WHERE issue_id IS NOT NULL;
