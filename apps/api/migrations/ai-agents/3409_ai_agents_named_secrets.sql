ALTER TABLE ai_agent_profiles
  ADD COLUMN instructions text NOT NULL DEFAULT '',
  ADD COLUMN context_action jsonb;

DROP TRIGGER ai_agent_profile_secrets ON ai_agent_profiles;
CREATE TRIGGER ai_agent_profile_secrets AFTER DELETE ON ai_agent_profiles FOR EACH ROW
  EXECUTE FUNCTION ai_agent_remove_content('ai-agents.named-secrets');
