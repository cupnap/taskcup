CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_attachments_file_rotation ON issue_attachments(key_id, rotation_due_at, id) WHERE sealed;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_attachments_thumbnail_rotation ON issue_attachments(thumbnail_key_id, rotation_due_at, id)
  WHERE sealed AND thumbnail_done;
