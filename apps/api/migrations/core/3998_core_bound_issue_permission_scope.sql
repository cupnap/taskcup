-- The scope table only needs to tell readers whether to check issue security.
-- The last writer lives on the issue itself and disappears with that issue.
ALTER TABLE issues ADD COLUMN security_scope_xid xid8;

CREATE FUNCTION stamp_issue_security_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.security_scope_xid := pg_current_xact_id();
  RETURN NEW;
END $$;

CREATE FUNCTION track_issue_security_scope() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  writer text := NEW.security_scope_xid::text;
BEGIN
  -- The AFTER trigger takes the epoch fence after the issue rows are written,
  -- as before. Subsequent rows and statements in the same transaction need
  -- no further writes. SET LOCAL follows transaction and savepoint rollback.
  IF current_setting('taskcup.issue_security_scope_writer',true) IS DISTINCT FROM writer THEN
    PERFORM mark_permission_scopes(ARRAY[ROW('issue-security',NULL,NULL)::permission_change_scope]);
    PERFORM set_config('taskcup.issue_security_scope_writer',writer,true);
  END IF;
  RETURN NULL;
END $$;

DROP TRIGGER permission_scope_issue_security ON issues;
CREATE TRIGGER stamp_issue_security_scope BEFORE UPDATE OF security_level_id ON issues
FOR EACH ROW WHEN (OLD.security_level_id IS DISTINCT FROM NEW.security_level_id)
EXECUTE FUNCTION stamp_issue_security_scope();
CREATE TRIGGER permission_scope_issue_security AFTER UPDATE OF security_level_id ON issues
FOR EACH ROW WHEN (OLD.security_level_id IS DISTINCT FROM NEW.security_level_id)
EXECUTE FUNCTION track_issue_security_scope();

DELETE FROM permission_scope_changes WHERE kind='issue';
-- Invalidate any snapshot that started before the old per-issue delta was removed.
SELECT mark_permission_scopes(ARRAY[ROW('global',NULL,NULL)::permission_change_scope]);
