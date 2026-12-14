-- Sprint history keeps the project and issue type at entry for reporting.
-- The board overview needs the current project of each open subtask instead.
ALTER TABLE board_sprint_history ADD COLUMN overview_project_id uuid;

CREATE OR REPLACE FUNCTION mark_board_sprint_history_subtask() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT t.subtask,coalesce(NEW.project_id,i.project_id),CASE WHEN t.subtask AND NEW.left_at IS NULL THEN i.project_id END
  INTO NEW.subtask,NEW.project_id,NEW.overview_project_id
  FROM issues i JOIN issue_types t ON t.id=i.type_id WHERE i.id=NEW.issue_id;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION record_board_sprint_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.board_sprint_id IS NOT NULL OR NEW.parent_id IS NOT NULL THEN
      PERFORM sync_board_sprint_history(NEW.id,false,NULL,clock_timestamp());
    END IF;
  ELSIF (OLD.board_sprint_id,OLD.project_id,OLD.parent_id,OLD.type_id,OLD.deleted_at)
        IS DISTINCT FROM (NEW.board_sprint_id,NEW.project_id,NEW.parent_id,NEW.type_id,NEW.deleted_at) THEN
    -- Cross-project moves reconcile every row using its own previous status.
    IF OLD.project_id<>NEW.project_id AND NEW.board_sprint_id IS NULL AND NEW.parent_id IS NULL
       AND NOT EXISTS (SELECT FROM board_sprint_history h WHERE h.issue_id=NEW.id AND h.left_at IS NULL) THEN
      RETURN NEW;
    END IF;
    PERFORM sync_board_sprint_history(
      NEW.id,OLD.project_id=NEW.project_id AND OLD.board_sprint_id IS DISTINCT FROM NEW.board_sprint_id,
      CASE WHEN OLD.project_id<>NEW.project_id THEN OLD.status_id END,clock_timestamp()
    );
    -- Moving between two parents in the same sprint keeps the entry record.
    -- Update the current project and type without rewriting those historical facts.
    IF (OLD.project_id,OLD.type_id) IS DISTINCT FROM (NEW.project_id,NEW.type_id) THEN
      UPDATE board_sprint_history h
      SET overview_project_id=CASE WHEN t.subtask THEN NEW.project_id END
      FROM issue_types t
      WHERE t.id=NEW.type_id AND h.issue_id=NEW.id AND h.left_at IS NULL
        AND h.overview_project_id IS DISTINCT FROM CASE WHEN t.subtask THEN NEW.project_id END;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

INSERT INTO core_backfills(name,completed_at) SELECT 'boards.overview_subtask_project',
  CASE WHEN EXISTS (SELECT FROM board_sprint_history) THEN NULL ELSE now() END;
