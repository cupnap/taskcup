ALTER TABLE ai_agent_sessions DROP CONSTRAINT ai_agent_sessions_error_check,
  ADD CONSTRAINT ai_agent_sessions_error_check CHECK (error IN (
    'AI_DISABLED','AI_CONTEXT_CHANGED','AI_PROVIDER_UNAVAILABLE','AI_INVALID_RESULT','AI_QUOTA_EXHAUSTED',
    'AI_INTERNAL_ERROR','AI_AGENT_ACTION_UNAVAILABLE'
  )) NOT VALID;

INSERT INTO core_backfills(name,constraint_relation,constraint_name) VALUES
  ('schema.ai_agent_sessions.job_failure_codes','ai_agent_sessions','ai_agent_sessions_error_check');
