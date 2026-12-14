ALTER TABLE issues
  ADD COLUMN external_link_count integer NOT NULL DEFAULT 0,
  ADD COLUMN linked_page_count integer NOT NULL DEFAULT 0,
  ADD COLUMN linked_design_count integer NOT NULL DEFAULT 0;

CREATE FUNCTION links_adjust_issue_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.issue_id IS NOT DISTINCT FROM OLD.issue_id THEN
    IF NEW.issue_id IS NOT NULL AND NEW.kind<>OLD.kind THEN
      UPDATE issues SET
        linked_page_count=linked_page_count+(NEW.kind='page')::integer-(OLD.kind='page')::integer,
        linked_design_count=linked_design_count+(NEW.kind='design')::integer-(OLD.kind='design')::integer
      WHERE id=NEW.issue_id;
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' AND OLD.issue_id IS NOT NULL THEN
    UPDATE issues SET external_link_count=external_link_count-1,
      linked_page_count=linked_page_count-(OLD.kind='page')::integer,
      linked_design_count=linked_design_count-(OLD.kind='design')::integer
    WHERE id=OLD.issue_id;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.issue_id IS NOT NULL THEN
    UPDATE issues SET external_link_count=external_link_count+1,
      linked_page_count=linked_page_count+(NEW.kind='page')::integer,
      linked_design_count=linked_design_count+(NEW.kind='design')::integer
    WHERE id=NEW.issue_id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER links_issue_counts AFTER INSERT OR DELETE OR UPDATE OF issue_id,kind ON external_links
  FOR EACH ROW EXECUTE FUNCTION links_adjust_issue_counts();
