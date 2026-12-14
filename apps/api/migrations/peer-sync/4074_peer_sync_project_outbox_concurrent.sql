CREATE INDEX CONCURRENTLY IF NOT EXISTS peer_sync_outbox_project_changes ON outbox_events((payload->>'projectId'),writer_xid,position)
  WHERE type IN ('issue.updated','issue.deleted','issue.commented','issue.comment.edited','issue.comment.deleted',
    'issue.attachment.added','issue.attachment.deleted','worklog.created','worklog.updated','worklog.deleted',
    'issue.link.added','issue.link.deleted');
