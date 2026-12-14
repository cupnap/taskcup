ALTER TABLE board_sprint_history ADD COLUMN subtask boolean;

-- Legacy memberships did not snapshot the type. Backfill from the stored issue.
UPDATE board_sprint_history h SET subtask=t.subtask
FROM issues i JOIN issue_types t ON t.id=i.type_id WHERE i.id=h.issue_id;

ALTER TABLE board_sprint_history ALTER COLUMN subtask SET NOT NULL;
COMMENT ON COLUMN board_sprint_history.subtask IS
  'Issue type at sprint entry. Exclude subtask rows from sprint commitment and completed points.';

CREATE FUNCTION mark_board_sprint_history_subtask() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT t.subtask INTO NEW.subtask FROM issues i JOIN issue_types t ON t.id=i.type_id WHERE i.id=NEW.issue_id;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mark_board_sprint_history_subtask BEFORE INSERT ON board_sprint_history
  FOR EACH ROW EXECUTE FUNCTION mark_board_sprint_history_subtask();
