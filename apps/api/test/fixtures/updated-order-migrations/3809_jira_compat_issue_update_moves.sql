-- The update time an issue had before each recent edit. A page cursor over the
-- updated order keeps an edited issue at its position as of the first page.
-- The rows are transient: losing them in a crash only lets cursors that were
-- open at that moment fall back to the current order, so the table writes no WAL.
CREATE UNLOGGED TABLE query_issue_update_moves (
  issue_id uuid NOT NULL,
  moved_by xid8 NOT NULL DEFAULT pg_current_xact_id(),
  previous timestamptz NOT NULL,
  moved_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX query_issue_update_moves_by_issue ON query_issue_update_moves(issue_id,moved_at);
CREATE INDEX query_issue_update_moves_by_age ON query_issue_update_moves(moved_at);

CREATE OR REPLACE FUNCTION query_sync_document_issue_row() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE query_document_issue_rows;
  ELSIF TG_OP='DELETE' THEN
    DELETE FROM query_document_issue_rows WHERE id=OLD.id;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO query_document_issue_rows(id,project_id,author_id,assignee_id,security_level_id,created_at,updated_at,
      deleted_at,type_id,archived_at,number,parent_id,team_id,resolution_id,status_id,board_sprint_id,story_points)
    VALUES(NEW.id,NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.updated_at,
      NEW.deleted_at,NEW.type_id,NEW.archived_at,NEW.number,NEW.parent_id,NEW.team_id,NEW.resolution_id,
      NEW.status_id,NEW.board_sprint_id,NEW.story_points);
  ELSIF (OLD.project_id,OLD.author_id,OLD.assignee_id,OLD.security_level_id,OLD.created_at,OLD.updated_at,OLD.deleted_at,
         OLD.type_id,OLD.archived_at,OLD.number,OLD.parent_id,OLD.team_id,OLD.resolution_id,
         OLD.status_id,OLD.board_sprint_id,OLD.story_points)
    IS DISTINCT FROM
        (NEW.project_id,NEW.author_id,NEW.assignee_id,NEW.security_level_id,NEW.created_at,NEW.updated_at,NEW.deleted_at,
         NEW.type_id,NEW.archived_at,NEW.number,NEW.parent_id,NEW.team_id,NEW.resolution_id,
         NEW.status_id,NEW.board_sprint_id,NEW.story_points) THEN
    IF OLD.updated_at IS DISTINCT FROM NEW.updated_at THEN
      INSERT INTO query_issue_update_moves(issue_id,previous) VALUES(OLD.id,OLD.updated_at);
    END IF;
    UPDATE query_document_issue_rows SET project_id=NEW.project_id,author_id=NEW.author_id,
      assignee_id=NEW.assignee_id,security_level_id=NEW.security_level_id,created_at=NEW.created_at,updated_at=NEW.updated_at,
      deleted_at=NEW.deleted_at,type_id=NEW.type_id,archived_at=NEW.archived_at,number=NEW.number,
      parent_id=NEW.parent_id,team_id=NEW.team_id,resolution_id=NEW.resolution_id,status_id=NEW.status_id,
      board_sprint_id=NEW.board_sprint_id,story_points=NEW.story_points WHERE id=OLD.id;
  END IF;
  RETURN NULL;
END
$$;
