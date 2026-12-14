UPDATE issues child
SET security_level_id = parent.security_level_id, updated_at = statement_timestamp()
FROM issues parent, issue_types t
WHERE child.parent_id = parent.id AND t.id = child.type_id AND t.subtask
  AND child.security_level_id IS DISTINCT FROM parent.security_level_id;
