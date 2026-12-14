CREATE TABLE crm_journal_scope (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL,
  connection_id uuid NOT NULL,
  created_at timestamptz NOT NULL,
  issue_id uuid,
  security_level_id uuid,
  author_id uuid,
  assignee_id uuid,
  listed boolean NOT NULL
);

CREATE INDEX crm_journal_scope_issue ON crm_journal_scope(issue_id) WHERE issue_id IS NOT NULL;
CREATE INDEX crm_journal_scope_unbound ON crm_journal_scope(project_id,connection_id,created_at DESC,id DESC)
  WHERE issue_id IS NULL;
CREATE INDEX crm_journal_scope_level ON crm_journal_scope(project_id,connection_id,security_level_id,created_at DESC,id DESC)
  WHERE listed AND issue_id IS NOT NULL;
CREATE INDEX crm_journal_scope_author ON crm_journal_scope(project_id,connection_id,security_level_id,author_id,created_at DESC,id DESC)
  WHERE listed AND issue_id IS NOT NULL AND author_id IS NOT NULL;
CREATE INDEX crm_journal_scope_assignee ON crm_journal_scope(project_id,connection_id,security_level_id,assignee_id,created_at DESC,id DESC)
  WHERE listed AND issue_id IS NOT NULL AND assignee_id IS NOT NULL;

CREATE FUNCTION crm_journal_project(r crm_records, i issues) RETURNS crm_journal_scope
LANGUAGE SQL IMMUTABLE
RETURN ROW(r.id,r.project_id,r.connection_id,r.created_at,coalesce(r.issue_id,r.target_issue_id),
  i.security_level_id,i.author_id,i.assignee_id,
  coalesce(r.issue_id,r.target_issue_id) IS NULL OR
    (i.id IS NOT NULL AND i.project_id=r.project_id AND i.deleted_at IS NULL AND i.archived_at IS NULL))::crm_journal_scope;

-- The source issue is locked against audience changes while projecting a record.
-- Updating the projection with the source record also deals with removal and cascades.
CREATE FUNCTION crm_journal_sync_record() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target issues%ROWTYPE;
BEGIN
  IF TG_OP='DELETE' THEN
    DELETE FROM crm_journal_scope WHERE id=OLD.id;
    RETURN NULL;
  END IF;
  IF TG_OP='UPDATE' AND (OLD.project_id,OLD.connection_id,OLD.created_at,OLD.issue_id,OLD.target_issue_id)
    IS NOT DISTINCT FROM (NEW.project_id,NEW.connection_id,NEW.created_at,NEW.issue_id,NEW.target_issue_id) THEN
    RETURN NULL;
  END IF;
  SELECT i.* INTO target FROM issues i WHERE i.id=coalesce(NEW.issue_id,NEW.target_issue_id) FOR SHARE;
  INSERT INTO crm_journal_scope SELECT * FROM crm_journal_project(NEW,target)
  ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,connection_id=excluded.connection_id,
    created_at=excluded.created_at,issue_id=excluded.issue_id,security_level_id=excluded.security_level_id,
    author_id=excluded.author_id,assignee_id=excluded.assignee_id,listed=excluded.listed;
  RETURN NULL;
END;
$$;

CREATE TRIGGER crm_journal_record AFTER INSERT OR UPDATE OF project_id,connection_id,created_at,issue_id,target_issue_id OR DELETE
ON crm_records FOR EACH ROW EXECUTE FUNCTION crm_journal_sync_record();

CREATE FUNCTION crm_journal_sync_issue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    UPDATE crm_journal_scope SET listed=false WHERE issue_id=OLD.id AND listed;
  ELSE
    UPDATE crm_journal_scope SET security_level_id=NEW.security_level_id,
      author_id=NEW.author_id,assignee_id=NEW.assignee_id,
      listed=NEW.project_id=project_id AND NEW.deleted_at IS NULL AND NEW.archived_at IS NULL
    WHERE issue_id=NEW.id;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER crm_journal_issue_update
AFTER UPDATE OF project_id,security_level_id,author_id,assignee_id,deleted_at,archived_at ON issues
FOR EACH ROW WHEN ((OLD.project_id,OLD.security_level_id,OLD.author_id,OLD.assignee_id,OLD.deleted_at,OLD.archived_at)
  IS DISTINCT FROM (NEW.project_id,NEW.security_level_id,NEW.author_id,NEW.assignee_id,NEW.deleted_at,NEW.archived_at))
EXECUTE FUNCTION crm_journal_sync_issue();

CREATE TRIGGER crm_journal_issue_delete AFTER DELETE ON issues
FOR EACH ROW EXECUTE FUNCTION crm_journal_sync_issue();

INSERT INTO core_backfills(name,completed_at)
SELECT 'crm.journal_scope',CASE WHEN EXISTS (SELECT FROM crm_records) THEN NULL ELSE now() END;
