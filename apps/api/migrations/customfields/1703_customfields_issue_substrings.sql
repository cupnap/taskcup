-- Keep case folding on issue writes and scan a narrow projection for substring searches.
CREATE TABLE query_issue_substrings (
  issue_id uuid PRIMARY KEY,
  title text COLLATE "C" NOT NULL,
  description text COLLATE "C" NOT NULL
);

CREATE FUNCTION query_sync_issue_substrings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    DELETE FROM query_issue_substrings WHERE issue_id=OLD.id;
  ELSE
    INSERT INTO query_issue_substrings VALUES(NEW.id,lower(NEW.title),lower(NEW.description))
    ON CONFLICT(issue_id) DO UPDATE SET title=excluded.title, description=excluded.description;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER query_sync_issue_substring AFTER INSERT OR UPDATE OF title,description OR DELETE ON issues
  FOR EACH ROW EXECUTE FUNCTION query_sync_issue_substrings();

INSERT INTO core_backfills(name,completed_at)
SELECT 'query.issue_substrings',CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;
