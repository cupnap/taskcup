CREATE INDEX CONCURRENTLY IF NOT EXISTS ai_agent_sessions_owner_issue_updated ON ai_agent_sessions
  (owner_id,issue_id,updated_at DESC,id DESC);
