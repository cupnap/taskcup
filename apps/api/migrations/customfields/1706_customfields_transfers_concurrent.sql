CREATE INDEX CONCURRENTLY IF NOT EXISTS customfield_transfer_batch ON customfield_values(field_id,issue_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS customfield_choice_value ON customfield_values(field_id,text_value,issue_id) WHERE text_value IS NOT NULL AND length(text_value)=36;
