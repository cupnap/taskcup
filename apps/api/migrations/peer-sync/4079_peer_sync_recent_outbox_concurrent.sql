CREATE INDEX CONCURRENTLY IF NOT EXISTS peer_sync_outbox_project_recent ON outbox_events((payload->>'projectId'),created_at,position)
  WHERE type IN ('issue.updated','issue.deleted','issue.commented','issue.comment.edited','issue.comment.deleted',
    'issue.attachment.added','issue.attachment.deleted','worklog.created','worklog.updated','worklog.deleted',
    'issue.link.added','issue.link.deleted');
