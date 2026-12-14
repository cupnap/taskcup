CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX customfield_contains ON customfield_values USING gin(field_id,text_value gin_trgm_ops)
WHERE text_value IS NOT NULL;

CREATE INDEX customfield_query_history ON issue_history(field,created_at,issue_id)
WHERE field='customFields' OR field LIKE 'customFields.%';
