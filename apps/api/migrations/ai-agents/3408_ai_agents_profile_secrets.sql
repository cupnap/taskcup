-- Marked instruction secrets live in their own sealed entry; profiles saved
-- earlier have none and keep publishing under the unmarked-text rules.
CREATE TRIGGER ai_agent_profile_secrets AFTER DELETE ON ai_agent_profiles FOR EACH ROW
  EXECUTE FUNCTION ai_agent_remove_content('ai-agents.profile-secrets');
