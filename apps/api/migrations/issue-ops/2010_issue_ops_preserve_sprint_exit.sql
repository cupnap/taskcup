CREATE OR REPLACE FUNCTION record_board_sprint_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.board_sprint_id IS NOT NULL OR NEW.parent_id IS NOT NULL THEN
      PERFORM sync_board_sprint_history(NEW.id,false,NULL,clock_timestamp());
    END IF;
  ELSIF (OLD.board_sprint_id,OLD.project_id,OLD.parent_id,OLD.type_id,OLD.deleted_at)
        IS DISTINCT FROM (NEW.board_sprint_id,NEW.project_id,NEW.parent_id,NEW.type_id,NEW.deleted_at) THEN
    PERFORM sync_board_sprint_history(
      NEW.id,OLD.project_id=NEW.project_id AND OLD.board_sprint_id IS DISTINCT FROM NEW.board_sprint_id,
      CASE WHEN OLD.project_id<>NEW.project_id THEN OLD.status_id END,clock_timestamp()
    );
  END IF;
  RETURN NEW;
END;
$$;
