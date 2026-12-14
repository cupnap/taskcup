-- Ordered search membership is stored at read time. Issue edits use the
-- original compact visibility trigger, which never writes on due-date edits.
ALTER TABLE issues RESET (fillfactor);

CREATE OR REPLACE TRIGGER query_sync_document_issue_row
AFTER INSERT OR UPDATE OF project_id,author_id,assignee_id,security_level_id,created_at,deleted_at,
  type_id,archived_at,number,parent_id,team_id,resolution_id,workflow_resolution,status_id,board_sprint_id,story_points
  OR DELETE ON issues
FOR EACH ROW EXECUTE FUNCTION query_sync_document_issue_row();

CREATE OR REPLACE FUNCTION query_sync_document_issue_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE query_document_issue_rows;
  ELSIF TG_OP='DELETE' THEN
    DELETE FROM query_document_issue_rows WHERE id=OLD.id;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO query_document_issue_rows(id,project_id,author_id,assignee_id,security_level_id,created_at,
      deleted_at,type_id,archived_at,number,parent_id,team_id,resolution_id,status_id,board_sprint_id,story_points)
    VALUES(NEW.id,NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,
      NEW.deleted_at,NEW.type_id,NEW.archived_at,NEW.number,NEW.parent_id,NEW.team_id,NEW.resolution_id,
      NEW.status_id,NEW.board_sprint_id,NEW.story_points);
  ELSIF (OLD.project_id,OLD.author_id,OLD.assignee_id,OLD.security_level_id,OLD.created_at,OLD.deleted_at,
         OLD.type_id,OLD.archived_at,OLD.number,OLD.parent_id,OLD.team_id,OLD.resolution_id,
         OLD.status_id,OLD.board_sprint_id,OLD.story_points)
    IS DISTINCT FROM
        (NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.deleted_at,
         NEW.type_id,NEW.archived_at,NEW.number,NEW.parent_id,NEW.team_id,NEW.resolution_id,
         NEW.status_id,NEW.board_sprint_id,NEW.story_points) THEN
    UPDATE query_document_issue_rows SET project_id=NEW.project_id,author_id=NEW.author_id,
      assignee_id=NEW.assignee_id,security_level_id=NEW.security_level_id,created_at=NEW.created_at,
      deleted_at=NEW.deleted_at,type_id=NEW.type_id,archived_at=NEW.archived_at,number=NEW.number,
      parent_id=NEW.parent_id,team_id=NEW.team_id,resolution_id=NEW.resolution_id,status_id=NEW.status_id,
      board_sprint_id=NEW.board_sprint_id,story_points=NEW.story_points WHERE id=OLD.id;
  END IF;
  RETURN NULL;
END
$$;

DELETE FROM core_backfills WHERE name='query.issue_update_order';
ALTER TABLE query_document_issue_rows DROP COLUMN updated_at;
DROP TABLE query_issue_update_moves;

CREATE TABLE query_search_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  total integer NOT NULL CHECK (total>0),
  issue_ids bytea NOT NULL,
  CHECK (octet_length(issue_ids)=16::bigint*total),
  expires_at timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '2 hours')
);
-- The ordered binary UUIDs have fixed width. PostgreSQL can fetch a substring
-- of an uncompressed out-of-line value without reading the whole snapshot.
ALTER TABLE query_search_snapshots ALTER COLUMN issue_ids SET STORAGE EXTERNAL;
CREATE INDEX query_search_snapshots_expiry ON query_search_snapshots(expires_at);
