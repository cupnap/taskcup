-- Earlier erasure events have already passed. The worker removes their sessions in portions.
INSERT INTO core_backfills(name,completed_at)
SELECT 'ai-agents.erased-owner-sessions', CASE WHEN NOT EXISTS (
  SELECT FROM users u WHERE u.deleted_at IS NOT NULL
  AND EXISTS (SELECT FROM ai_agent_sessions s WHERE s.owner_id=u.id)
) THEN now() END;
