CREATE FUNCTION record_board_sprint_membership() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  changed_at timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.board_sprint_id IS NOT DISTINCT FROM NEW.board_sprint_id
      AND (OLD.deleted_at IS NULL) = (NEW.deleted_at IS NULL) THEN
      RETURN NEW;
    END IF;
    IF OLD.deleted_at IS NULL AND OLD.board_sprint_id IS NOT NULL THEN
      UPDATE board_sprint_history
      SET left_at=changed_at,end_points=NEW.story_points
      WHERE issue_id=OLD.id AND sprint_id=OLD.board_sprint_id AND left_at IS NULL;
    END IF;
  END IF;

  IF NEW.deleted_at IS NULL AND NEW.board_sprint_id IS NOT NULL THEN
    INSERT INTO board_sprint_history (sprint_id,issue_id,entered_at,start_points)
    SELECT id,NEW.id,changed_at,CASE WHEN status='active' THEN NEW.story_points END
    FROM board_sprints WHERE id=NEW.board_sprint_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER record_board_sprint_membership AFTER INSERT OR UPDATE OF board_sprint_id,deleted_at ON issues
  FOR EACH ROW EXECUTE FUNCTION record_board_sprint_membership();
