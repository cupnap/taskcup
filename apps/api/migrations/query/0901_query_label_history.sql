-- WAS tests both sides of a label change. One partial GIN index serves
-- membership probes on either JSON array without indexing other fields.
CREATE INDEX query_history_labels ON issue_history USING gin (old_value, new_value)
  WHERE field='labels';
