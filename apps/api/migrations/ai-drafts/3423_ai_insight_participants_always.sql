-- Whether an author or assignee change hides work depends on the issue.view rule
-- in force when an insight is read, not when the issue is written: a rule
-- removed and restored around a reassignment must still invalidate results.
CREATE OR REPLACE FUNCTION advance_ai_insight_visibility() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A bulk write records one change per project and kind for its entire transaction.
  -- A project deleted in the same statement no longer has a row to reference.
  INSERT INTO ai_insight_visibility_changes(project_id,kind,revision)
  SELECT p.id,TG_ARGV[0],pg_current_xact_id() FROM projects p WHERE p.id=OLD.project_id
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END
$$;
