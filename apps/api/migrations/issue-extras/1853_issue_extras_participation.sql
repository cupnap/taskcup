ALTER TABLE issues
  ADD COLUMN votes_count integer,
  ADD COLUMN watchers_count integer;
ALTER TABLE issues
  ALTER COLUMN votes_count SET DEFAULT 0,
  ALTER COLUMN watchers_count SET DEFAULT 0;

INSERT INTO core_backfills(name,completed_at)
SELECT 'issue-extras.participation',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;

CREATE FUNCTION issue_extras_refresh_participation_count() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  counter text := TG_ARGV[0];
BEGIN
  -- An unfilled counter stays NULL. Updating the issue still serializes the write with the backfill.
  IF TG_OP <> 'INSERT' THEN
    EXECUTE format('UPDATE issues SET %1$I=%1$I-1 WHERE id=$1', counter) USING OLD.issue_id;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    EXECUTE format('UPDATE issues SET %1$I=%1$I+1 WHERE id=$1', counter) USING NEW.issue_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER issue_votes_count AFTER INSERT OR DELETE OR UPDATE OF issue_id ON issue_votes
  FOR EACH ROW EXECUTE FUNCTION issue_extras_refresh_participation_count('votes_count');
CREATE TRIGGER issue_watchers_count AFTER INSERT OR DELETE OR UPDATE OF issue_id ON issue_watchers
  FOR EACH ROW EXECUTE FUNCTION issue_extras_refresh_participation_count('watchers_count');

CREATE TABLE issue_flag_comments (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  body_hash bytea NOT NULL,
  PRIMARY KEY (issue_id,author_id,body_hash)
);
