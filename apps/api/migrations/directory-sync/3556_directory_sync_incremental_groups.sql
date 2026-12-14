DROP TRIGGER directory_sync_rebuild_groups ON directory_sync_group_edges;
DROP FUNCTION directory_sync_refresh_groups();

CREATE FUNCTION directory_sync_lock_edges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('directory-sync.group-edges'));
  RETURN NULL;
END $$;
CREATE TRIGGER directory_sync_lock_edges BEFORE INSERT OR UPDATE OR DELETE ON directory_sync_group_edges
FOR EACH STATEMENT EXECUTE FUNCTION directory_sync_lock_edges();

CREATE FUNCTION directory_sync_refresh_ancestors(parents uuid[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE affected uuid[];
BEGIN
  IF parents IS NULL THEN RETURN; END IF;
  SELECT array_agg(id) INTO affected FROM (
    SELECT unnest(parents) AS id
    UNION SELECT parent_id FROM directory_sync_group_closure WHERE child_id=ANY(parents)
  ) lineage;
  DELETE FROM directory_sync_group_closure WHERE parent_id=ANY(affected);
  INSERT INTO directory_sync_group_closure(child_id,parent_id)
  WITH RECURSIVE descendants(child_id,parent_id) AS (
    SELECT child_id,parent_id FROM directory_sync_group_edges WHERE parent_id=ANY(affected)
    UNION
    SELECT e.child_id,d.parent_id FROM descendants d JOIN directory_sync_group_edges e ON e.parent_id=d.child_id
  ) SELECT child_id,parent_id FROM descendants;
  IF EXISTS(SELECT FROM directory_sync_group_closure WHERE parent_id=ANY(affected) AND child_id=parent_id) THEN
    RAISE EXCEPTION 'Group nesting forms a cycle' USING ERRCODE='23514', CONSTRAINT='directory_sync_group_cycle';
  END IF;
END $$;

CREATE FUNCTION directory_sync_refresh_new_edges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM directory_sync_refresh_ancestors((SELECT array_agg(DISTINCT parent_id) FROM new_edges));
  RETURN NULL;
END $$;
CREATE FUNCTION directory_sync_refresh_old_edges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM directory_sync_refresh_ancestors((SELECT array_agg(DISTINCT parent_id) FROM old_edges));
  RETURN NULL;
END $$;
CREATE FUNCTION directory_sync_refresh_updated_edges() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM directory_sync_refresh_ancestors(ARRAY(SELECT parent_id FROM old_edges UNION SELECT parent_id FROM new_edges));
  RETURN NULL;
END $$;
CREATE TRIGGER directory_sync_refresh_insert AFTER INSERT ON directory_sync_group_edges
REFERENCING NEW TABLE AS new_edges FOR EACH STATEMENT EXECUTE FUNCTION directory_sync_refresh_new_edges();
CREATE TRIGGER directory_sync_refresh_delete AFTER DELETE ON directory_sync_group_edges
REFERENCING OLD TABLE AS old_edges FOR EACH STATEMENT EXECUTE FUNCTION directory_sync_refresh_old_edges();
CREATE TRIGGER directory_sync_refresh_update AFTER UPDATE ON directory_sync_group_edges
REFERENCING OLD TABLE AS old_edges NEW TABLE AS new_edges FOR EACH STATEMENT EXECUTE FUNCTION directory_sync_refresh_updated_edges();
