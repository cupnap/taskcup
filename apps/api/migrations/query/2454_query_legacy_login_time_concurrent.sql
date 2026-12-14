CREATE INDEX CONCURRENTLY IF NOT EXISTS query_legacy_session_user_time ON sessions(user_id,created_at DESC,id DESC)
  WHERE query_legacy_login_copied IS DISTINCT FROM false;
