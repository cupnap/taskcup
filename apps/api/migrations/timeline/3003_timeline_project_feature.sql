UPDATE projects SET features=features || '{"timeline":false}'::jsonb WHERE NOT timeline_enabled;
