CREATE INDEX CONCURRENTLY IF NOT EXISTS notifications_comment_unread ON notifications(user_id,id)
  WHERE has_comment_changes AND read_at IS NULL;
