-- Replicas of the previous release may have saved sources without declared fields after 3412.
-- The instructions that 3409 made public are checked again by migrate.ts.
UPDATE ai_agent_profiles SET context_action=context_action || '{"fields":[]}'::jsonb
WHERE context_action IS NOT NULL AND NOT context_action ? 'fields';
