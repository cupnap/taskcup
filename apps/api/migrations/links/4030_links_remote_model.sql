-- Issue links live in issue_remote_links, the model of the remote link API; external_links keeps project pages.
DROP TRIGGER links_issue_counts ON external_links;

ALTER TABLE issue_remote_links
  ADD COLUMN kind text NOT NULL DEFAULT 'link',
  ADD COLUMN display text NOT NULL DEFAULT 'inline',
  ADD COLUMN version integer NOT NULL DEFAULT 1,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN counted boolean NOT NULL DEFAULT false;
ALTER TABLE issue_remote_links
  ALTER COLUMN created_at SET DEFAULT clock_timestamp(),
  ALTER COLUMN counted SET DEFAULT true,
  ADD CONSTRAINT issue_remote_links_kind CHECK (kind IN ('link','page','design')),
  ADD CONSTRAINT issue_remote_links_display CHECK (display IN ('url','inline','card','embed')),
  ADD CONSTRAINT issue_remote_links_version CHECK (version > 0);

-- `counted` marks a link included in the issue's link counts. Smart links were counted by the trigger on
-- external_links and move with their counts. Remote links that predate this migration are not counted yet:
-- the trigger never subtracts them, and counting them is a background fill of issues (not a migration write).
INSERT INTO issue_remote_links(id,issue_id,global_id,data,kind,display,version,counted)
SELECT l.id,l.issue_id,
  CASE WHEN length(l.url)<=255 AND row_number() OVER (PARTITION BY l.issue_id,l.url ORDER BY l.id)=1
    AND NOT EXISTS (SELECT FROM issue_remote_links r WHERE r.issue_id=l.issue_id AND r.global_id=l.url) THEN l.url END,
  jsonb_build_object('object',jsonb_build_object('url',l.url,'title',l.title)),l.kind,l.display,l.version,true
FROM external_links l WHERE l.issue_id IS NOT NULL;
DELETE FROM external_links WHERE issue_id IS NOT NULL;

DROP TABLE external_link_preview_jobs;
DROP TABLE external_link_preview_owners;
DROP INDEX external_links_project_page;
ALTER TABLE external_links
  DROP COLUMN issue_id,
  DROP COLUMN preview,
  DROP COLUMN preview_url,
  DROP COLUMN preview_expires_at,
  DROP COLUMN preview_request_version,
  DROP COLUMN preview_credential,
  ADD COLUMN created_at timestamptz NOT NULL DEFAULT '-infinity',
  ALTER COLUMN project_id SET NOT NULL;
ALTER TABLE external_links ALTER COLUMN created_at SET DEFAULT clock_timestamp();
CREATE INDEX external_links_project_order ON external_links(project_id,created_at,id);

DROP FUNCTION links_adjust_issue_counts();
CREATE FUNCTION links_adjust_remote_counts() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' AND NEW.issue_id=OLD.issue_id AND NEW.counted AND OLD.counted THEN
    IF NEW.kind<>OLD.kind THEN
      UPDATE issues SET
        linked_page_count=linked_page_count+(NEW.kind='page')::integer-(OLD.kind='page')::integer,
        linked_design_count=linked_design_count+(NEW.kind='design')::integer-(OLD.kind='design')::integer
      WHERE id=NEW.issue_id;
    END IF;
    RETURN NULL;
  END IF;
  IF TG_OP<>'INSERT' AND OLD.counted THEN
    UPDATE issues SET external_link_count=external_link_count-1,
      linked_page_count=linked_page_count-(OLD.kind='page')::integer,
      linked_design_count=linked_design_count-(OLD.kind='design')::integer
    WHERE id=OLD.issue_id;
  END IF;
  IF TG_OP<>'DELETE' AND NEW.counted THEN
    UPDATE issues SET external_link_count=external_link_count+1,
      linked_page_count=linked_page_count+(NEW.kind='page')::integer,
      linked_design_count=linked_design_count+(NEW.kind='design')::integer
    WHERE id=NEW.issue_id;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER links_issue_counts AFTER INSERT OR DELETE OR UPDATE OF issue_id,kind,counted ON issue_remote_links
  FOR EACH ROW EXECUTE FUNCTION links_adjust_remote_counts();
