CREATE INDEX CONCURRENTLY IF NOT EXISTS customfield_rich_values ON customfield_values(field_id)
  WHERE jsonb_typeof(value) = 'object';
