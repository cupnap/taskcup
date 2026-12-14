ALTER TABLE issues
  ADD COLUMN creator_id uuid,
  ADD COLUMN start_date date,
  ADD COLUMN environment text,
  ADD COLUMN epic_name varchar(255),
  ADD COLUMN epic_color varchar(7),
  ADD COLUMN epic_status text,
  ADD COLUMN flagged boolean NOT NULL DEFAULT false;
ALTER TABLE issues
  ADD FOREIGN KEY (creator_id) REFERENCES users NOT VALID,
  ADD CONSTRAINT issues_epic_color_check CHECK (epic_color ~ '^#[0-9a-f]{6}$') NOT VALID,
  ADD CONSTRAINT issues_epic_status_check CHECK (epic_status IN ('todo','in_progress','done')) NOT VALID;

INSERT INTO core_backfills(name,completed_at)
SELECT 'issue-extras.creator',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;

CREATE FUNCTION issues_assign_creator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    NEW.creator_id := coalesce(NEW.creator_id,OLD.author_id);
  ELSE
    NEW.creator_id := coalesce(NEW.creator_id,NEW.author_id);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER issues_assign_creator BEFORE INSERT OR UPDATE OF author_id ON issues
  FOR EACH ROW EXECUTE FUNCTION issues_assign_creator();

CREATE TABLE issue_votes (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (issue_id,user_id)
);
