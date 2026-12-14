CREATE FUNCTION board_sync_business_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    UPDATE boards SET version=version+1 WHERE project_id=OLD.project_id AND kind='business';
    DELETE FROM board_columns c
    USING board_column_statuses m, boards b
    WHERE b.kind='business' AND b.id=m.board_id AND m.status_id=OLD.id
      AND c.board_id=b.id AND c.id=m.column_id;
    RETURN OLD;
  END IF;

  IF TG_OP = 'UPDATE' THEN
    UPDATE boards SET version=version+1 WHERE project_id=NEW.project_id AND kind='business';
    RETURN NEW;
  END IF;

  WITH business AS MATERIALIZED (
    SELECT id FROM boards WHERE project_id=NEW.project_id AND kind='business'
    ORDER BY id FOR UPDATE
  ), added AS (
    INSERT INTO board_columns(board_id,name,position)
    SELECT b.id,NEW.name,coalesce((SELECT max(c.position)+1 FROM board_columns c WHERE c.board_id=b.id),0)
    FROM business b RETURNING id,board_id
  )
  INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
  SELECT NEW.project_id,board_id,id,NEW.id FROM added;
  UPDATE boards SET version=version+1 WHERE project_id=NEW.project_id AND kind='business';
  RETURN NEW;
END $$;

CREATE TRIGGER board_business_status_insert AFTER INSERT ON issue_statuses
  FOR EACH ROW EXECUTE FUNCTION board_sync_business_status();
CREATE TRIGGER board_business_status_delete BEFORE DELETE ON issue_statuses
  FOR EACH ROW EXECUTE FUNCTION board_sync_business_status();
CREATE TRIGGER board_business_status_update AFTER UPDATE OF name,category ON issue_statuses
  FOR EACH ROW WHEN (OLD.name IS DISTINCT FROM NEW.name OR OLD.category IS DISTINCT FROM NEW.category)
  EXECUTE FUNCTION board_sync_business_status();
