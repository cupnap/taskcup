CREATE TABLE peer_sync_comment_origins (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  source_id uuid NOT NULL,
  comment_id uuid NOT NULL,
  PRIMARY KEY (issue_id,source_id),
  UNIQUE (issue_id,comment_id)
);

INSERT INTO peer_sync_comment_origins(issue_id,source_id,comment_id)
SELECT DISTINCT ON (issue_id,source_id) issue_id,source_id,comment_id
FROM peer_sync_comment_receipts
WHERE source_id IS NOT NULL
ORDER BY issue_id,source_id,created_at,request_id
ON CONFLICT DO NOTHING;
