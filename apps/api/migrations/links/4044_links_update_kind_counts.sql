CREATE OR REPLACE FUNCTION links_adjust_remote_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.issue_id=OLD.issue_id AND NEW.counted=OLD.counted THEN
    IF NEW.kind<>OLD.kind THEN
      IF NEW.counted THEN
        UPDATE issues SET
          linked_page_count=linked_page_count+(NEW.kind='page')::integer-(OLD.kind='page')::integer,
          linked_design_count=linked_design_count+(NEW.kind='design')::integer-(OLD.kind='design')::integer
        WHERE id=NEW.issue_id;
      ELSE
        UPDATE links_pending_counts SET
          pages=pages+(NEW.kind='page')::integer-(OLD.kind='page')::integer,
          designs=designs+(NEW.kind='design')::integer-(OLD.kind='design')::integer
        WHERE issue_id=NEW.issue_id;
      END IF;
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' THEN PERFORM links_shift_count(OLD.issue_id,OLD.kind,OLD.counted,-1); END IF;
  IF TG_OP<>'DELETE' THEN PERFORM links_shift_count(NEW.issue_id,NEW.kind,NEW.counted,1); END IF;
  RETURN NULL;
END;
$$;
