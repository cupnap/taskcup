ALTER TABLE permission_change_epoch ADD COLUMN writer_xid xid8;

-- A statement, cascade or migration can change authorization without passing
-- through AccessService. Advance the same epoch once per writing transaction.
CREATE FUNCTION mark_permission_change() RETURNS void LANGUAGE sql AS $$
  UPDATE permission_change_epoch SET epoch=epoch+1,writer_xid=pg_current_xact_id()
  WHERE writer_xid IS DISTINCT FROM pg_current_xact_id()
$$;

CREATE FUNCTION track_permission_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mark_permission_change();
  RETURN NULL;
END $$;

CREATE TRIGGER permission_epoch_account_update
AFTER UPDATE OF active,sysadmin,service_account,deletion_at,deleted_at,anonymous_author ON users
FOR EACH ROW WHEN ((OLD.active,OLD.sysadmin,OLD.service_account,OLD.deletion_at,OLD.deleted_at,OLD.anonymous_author)
  IS DISTINCT FROM (NEW.active,NEW.sysadmin,NEW.service_account,NEW.deletion_at,NEW.deleted_at,NEW.anonymous_author))
EXECUTE FUNCTION track_permission_change();

CREATE TRIGGER permission_epoch_account_removal
AFTER DELETE OR TRUNCATE ON users FOR EACH STATEMENT EXECUTE FUNCTION track_permission_change();

CREATE TRIGGER permission_epoch_group_members
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON permission_group_members
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_change();

CREATE TRIGGER permission_epoch_group_edges
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON directory_sync_group_edges
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_change();

CREATE TRIGGER permission_epoch_group_closure
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON directory_sync_group_closure
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_change();

CREATE TRIGGER permission_epoch_project_members
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON project_members
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_change();

CREATE TRIGGER permission_epoch_project_assignments
AFTER INSERT OR UPDATE OR DELETE OR TRUNCATE ON permission_assignments
FOR EACH STATEMENT EXECUTE FUNCTION track_permission_change();
