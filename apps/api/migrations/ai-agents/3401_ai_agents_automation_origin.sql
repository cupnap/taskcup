ALTER TABLE ai_agent_sessions
  ALTER COLUMN owner_credential DROP NOT NULL,
  ADD COLUMN automation_rule_id uuid REFERENCES automation_rules(id) ON DELETE CASCADE,
  ADD COLUMN automation_rule_version integer,
  ADD COLUMN automation_actor_id uuid REFERENCES users(id) ON DELETE CASCADE,
  ADD CONSTRAINT ai_agent_session_origin CHECK (
    (owner_credential IS NOT NULL AND automation_rule_id IS NULL AND automation_rule_version IS NULL AND automation_actor_id IS NULL)
    OR (owner_credential IS NULL AND automation_rule_id IS NOT NULL AND automation_rule_version IS NOT NULL
      AND automation_rule_version > 0 AND automation_actor_id IS NOT NULL)
  );

CREATE INDEX ai_agent_sessions_automation_rule ON ai_agent_sessions (automation_rule_id) WHERE automation_rule_id IS NOT NULL;
CREATE INDEX ai_agent_sessions_automation_actor ON ai_agent_sessions (automation_actor_id) WHERE automation_actor_id IS NOT NULL;
