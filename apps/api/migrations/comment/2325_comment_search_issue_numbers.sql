-- The compact visibility scan can order comment hits by rank without reading
-- the wide issue heap. Keep the sort key available to the compact query source.
CREATE TABLE query_issue_numbers (
  issue_id uuid PRIMARY KEY,
  number integer NOT NULL
);

INSERT INTO core_backfills(name,completed_at)
SELECT 'comment.issue_numbers',CASE WHEN NOT EXISTS (SELECT FROM issues) THEN now() END;

CREATE FUNCTION query_sync_issue_number() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE query_issue_numbers;
  ELSIF TG_OP='DELETE' THEN
    DELETE FROM query_issue_numbers WHERE issue_id=OLD.id;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO query_issue_numbers VALUES(NEW.id,NEW.number);
  ELSIF NEW.number IS DISTINCT FROM OLD.number THEN
    UPDATE query_issue_numbers SET number=NEW.number WHERE issue_id=NEW.id;
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER query_sync_issue_number AFTER INSERT OR UPDATE OF number OR DELETE ON issues
  FOR EACH ROW EXECUTE FUNCTION query_sync_issue_number();
CREATE TRIGGER query_truncate_issue_number AFTER TRUNCATE ON issues
  FOR EACH STATEMENT EXECUTE FUNCTION query_sync_issue_number();
