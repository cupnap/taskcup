-- A bulk project move reassigns worklog ownership once per statement.
DROP TRIGGER worklog_move_entry_project ON issues;
CREATE OR REPLACE FUNCTION worklog_move_entry_project() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Comparing each entry with its issue's new project avoids joining the old and new transition
  -- tables: they have no statistics, and that join made a 20,000-row status change quadratic.
  -- The update runs only when an entry moves: worklog statement triggers write issues back.
  IF EXISTS (SELECT FROM moved_issues n JOIN worklog_entries w ON w.issue_id=n.id WHERE w.project_id<>n.project_id) THEN
    UPDATE worklog_entries w SET project_id=n.project_id
      FROM moved_issues n WHERE w.issue_id=n.id AND w.project_id<>n.project_id;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER worklog_move_entry_project AFTER UPDATE ON issues
  REFERENCING NEW TABLE AS moved_issues
  FOR EACH STATEMENT EXECUTE FUNCTION worklog_move_entry_project();

CREATE OR REPLACE FUNCTION record_board_sprint_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.board_sprint_id IS NOT NULL OR NEW.parent_id IS NOT NULL THEN
      PERFORM sync_board_sprint_history(NEW.id,false,NULL,clock_timestamp());
    END IF;
  ELSIF (OLD.board_sprint_id,OLD.project_id,OLD.parent_id,OLD.type_id,OLD.deleted_at)
        IS DISTINCT FROM (NEW.board_sprint_id,NEW.project_id,NEW.parent_id,NEW.type_id,NEW.deleted_at) THEN
    -- Cross-project moves handle each subtask separately. A root without a
    -- destination sprint or open interval has no sprint history to reconcile.
    IF OLD.project_id<>NEW.project_id AND NEW.board_sprint_id IS NULL AND NEW.parent_id IS NULL
       AND NOT EXISTS (SELECT FROM board_sprint_history h WHERE h.issue_id=NEW.id AND h.left_at IS NULL) THEN
      RETURN NEW;
    END IF;
    PERFORM sync_board_sprint_history(
      NEW.id,OLD.project_id=NEW.project_id AND OLD.board_sprint_id IS DISTINCT FROM NEW.board_sprint_id,
      CASE WHEN OLD.project_id<>NEW.project_id THEN OLD.status_id END,clock_timestamp()
    );
  END IF;
  RETURN NEW;
END;
$$;
