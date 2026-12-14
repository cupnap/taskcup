CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_trash_expiration ON issues(deleted_at,id)
  WHERE deleted_at IS NOT NULL AND (trash_root IS NULL OR trash_root=id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_parent_all ON issues(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_audit_object ON audit_entries(object_id) WHERE object_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_notification_issue ON notifications(issue_id) WHERE issue_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_mail_issue ON mail_delivery(issue_id) WHERE issue_id IS NOT NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS issue_ops_webhook_issue ON webhook_deliveries USING gin(issue_ids);
