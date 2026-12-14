ALTER TABLE issue_comments ADD COLUMN external_author jsonb;
ALTER TABLE worklog_entries ADD COLUMN external_author jsonb;
ALTER TABLE peer_sync_items DROP CONSTRAINT peer_sync_items_kind_check,
  ADD CONSTRAINT peer_sync_items_kind_check CHECK (kind IN ('comment','attachment','worklog'));
ALTER TABLE peer_sync_configurations ADD COLUMN sync_worklogs boolean NOT NULL DEFAULT false;

CREATE TABLE peer_sync_worklog_versions (
  issue_id uuid PRIMARY KEY REFERENCES issues(id) ON DELETE CASCADE,
  revision bigint NOT NULL DEFAULT 1
);

CREATE FUNCTION peer_sync_bump_worklog_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF (TG_OP='INSERT' AND NEW.restriction IS NOT NULL)
    OR (TG_OP='DELETE' AND OLD.restriction IS NOT NULL)
    OR (TG_OP='UPDATE' AND NEW.restriction IS NOT NULL AND OLD.restriction IS NOT NULL) THEN
    RETURN NULL;
  END IF;
  INSERT INTO peer_sync_worklog_versions(issue_id)
  SELECT id FROM issues WHERE id=coalesce(NEW.issue_id,OLD.issue_id)
  ON CONFLICT(issue_id) DO UPDATE SET revision=peer_sync_worklog_versions.revision+1;
  RETURN NULL;
END
$$;

CREATE TRIGGER peer_sync_worklog_changed AFTER INSERT OR UPDATE OR DELETE ON worklog_entries
  FOR EACH ROW EXECUTE FUNCTION peer_sync_bump_worklog_version();

CREATE TABLE peer_sync_worklog_receipts (
  issue_id uuid NOT NULL REFERENCES issues(id) ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  worklog_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(issue_id,actor_id,request_id)
);

CREATE INDEX peer_sync_worklog_receipts_age ON peer_sync_worklog_receipts(created_at,request_id);
