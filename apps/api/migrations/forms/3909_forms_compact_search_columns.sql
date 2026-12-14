ALTER TABLE query_document_issue_rows
  ADD COLUMN form_count integer,
  ADD COLUMN open_form_count integer,
  ADD COLUMN submitted_form_count integer,
  ADD COLUMN locked_form_count integer;

CREATE FUNCTION sync_compact_form_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE query_document_issue_rows SET form_count=NEW.form_count,open_form_count=NEW.open_form_count,
    submitted_form_count=NEW.submitted_form_count,locked_form_count=NEW.locked_form_count
  WHERE id=NEW.id;
  RETURN NULL;
END
$$;

CREATE TRIGGER sync_compact_form_counts
AFTER UPDATE OF form_count,open_form_count,submitted_form_count,locked_form_count ON issues
FOR EACH ROW WHEN (
  (OLD.form_count,OLD.open_form_count,OLD.submitted_form_count,OLD.locked_form_count)
  IS DISTINCT FROM (NEW.form_count,NEW.open_form_count,NEW.submitted_form_count,NEW.locked_form_count)
) EXECUTE FUNCTION sync_compact_form_counts();
