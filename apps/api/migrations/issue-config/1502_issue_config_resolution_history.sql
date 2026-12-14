CREATE INDEX issue_resolution_history_old ON issue_history(old_value,issue_id) WHERE field='resolution';
CREATE INDEX issue_resolution_history_new ON issue_history(new_value,issue_id) WHERE field='resolution';
