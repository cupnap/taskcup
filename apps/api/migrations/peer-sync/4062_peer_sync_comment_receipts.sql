CREATE TABLE peer_sync_comment_receipts (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  comment_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (issue_id,actor_id,request_id)
);

CREATE INDEX peer_sync_comment_receipts_created ON peer_sync_comment_receipts(created_at,request_id);
