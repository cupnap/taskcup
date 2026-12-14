-- A data source declares the response fields the model may read; sources saved before have none.
UPDATE ai_agent_profiles SET context_action=context_action || '{"fields":[]}'::jsonb
WHERE context_action IS NOT NULL AND NOT context_action ? 'fields';
