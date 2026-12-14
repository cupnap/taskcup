ALTER TABLE ai_agent_profiles
  ADD COLUMN execution text NOT NULL DEFAULT 'external' CHECK (execution IN ('external', 'builtIn'));

ALTER TABLE ai_agent_sessions
  ADD COLUMN job_id uuid,
  ADD COLUMN automation_run_id uuid,
  ADD COLUMN invocation text NOT NULL DEFAULT 'private' CHECK (invocation IN ('private','assignment','mention','privateMention')),
  ADD COLUMN source_comment_id uuid,
  ADD CONSTRAINT ai_agent_mention_source CHECK ((invocation IN ('mention','privateMention')) = (source_comment_id IS NOT NULL));

CREATE UNIQUE INDEX ai_agent_sessions_job ON ai_agent_sessions(job_id) WHERE job_id IS NOT NULL;
CREATE INDEX ai_agent_sessions_mention_projects ON ai_agent_sessions(owner_id,agent_id) WHERE source_comment_id IS NOT NULL;
