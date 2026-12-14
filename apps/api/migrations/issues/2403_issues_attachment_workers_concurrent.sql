CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_attachments_unsealed ON issue_attachments(id) WHERE NOT sealed;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_attachments_thumbnail_pending ON issue_attachments(thumbnail_attempt_at, id)
  WHERE NOT thumbnail_done AND preview AND size <= 20971520;
