-- Capture a child's inherited hold even when creation or reparenting happens
-- after the transfer has already quarantined the parent.
CREATE UNIQUE INDEX peer_project_owned_level ON peer_project_passes(restricted_level_id) WHERE restricted_level_id IS NOT NULL;

CREATE FUNCTION peer_project_place_subtask() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  parent_level uuid;
  restore_level uuid;
  own_level uuid;
  old_managed boolean := false;
BEGIN
  IF TG_OP='UPDATE' THEN
    IF (NEW.project_id,NEW.type_id,NEW.parent_id) IS NOT DISTINCT FROM
       (OLD.project_id,OLD.type_id,OLD.parent_id) THEN RETURN NEW; END IF;
    old_managed := EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id=OLD.security_level_id);
  END IF;
  IF EXISTS(SELECT FROM issue_types WHERE id=NEW.type_id AND subtask) THEN
    SELECT i.security_level_id INTO parent_level FROM issues i WHERE i.id=NEW.parent_id FOR SHARE;
  END IF;
  IF NOT old_managed AND NOT EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id=parent_level) THEN RETURN NEW; END IF;
  SELECT h.previous_level_id INTO restore_level FROM peer_project_held_levels h WHERE h.issue_id=NEW.id;
  IF TG_OP='UPDATE' AND NEW.project_id<>OLD.project_id THEN
    restore_level:=NEW.security_level_id;
  END IF;
  IF old_managed AND NOT EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id=parent_level) THEN
    INSERT INTO peer_project_issue_access(binding_id,restricted,releasing)
      SELECT b.id,false,gen_random_uuid() FROM peer_sync_bindings b JOIN peer_project_passes p ON p.site_id=b.site_id
      WHERE b.issue_id=NEW.id AND EXISTS(SELECT FROM peer_sync_items r WHERE r.binding_id=b.id AND r.origin='remote')
      ON CONFLICT(binding_id) DO UPDATE SET releasing=gen_random_uuid(),release_after=NULL
        WHERE (NOT peer_project_issue_access.restricted OR peer_project_issue_access.kept_open) AND peer_project_issue_access.releasing IS NULL;
  END IF;
  SELECT p.restricted_level_id INTO own_level FROM peer_sync_bindings b JOIN peer_project_issue_access a ON a.binding_id=b.id
    JOIN peer_project_passes p ON p.site_id=b.site_id
    WHERE b.issue_id=NEW.id AND ((a.restricted AND NOT a.kept_open) OR a.releasing IS NOT NULL) LIMIT 1;
  IF own_level IS NOT NULL THEN
    IF TG_OP='UPDATE' AND NEW.project_id<>OLD.project_id THEN
      RAISE EXCEPTION 'Source access controls this issue security level'
        USING ERRCODE='23514',CONSTRAINT='peer_project_held_level_guard';
    END IF;
    NEW.security_level_id:=own_level;
  ELSIF EXISTS(SELECT FROM issue_types WHERE id=NEW.type_id AND subtask) THEN
    NEW.security_level_id:=parent_level;
  ELSE
    NEW.security_level_id:=restore_level;
  END IF;
  IF NOT EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id=NEW.security_level_id) THEN
    DELETE FROM peer_project_held_levels WHERE issue_id=NEW.id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER peer_project_place_new_subtask BEFORE INSERT ON issues
  FOR EACH ROW WHEN (NEW.parent_id IS NOT NULL) EXECUTE FUNCTION peer_project_place_subtask();
CREATE TRIGGER peer_project_00_place_subtask BEFORE UPDATE OF type_id,parent_id,project_id ON issues
  FOR EACH ROW WHEN (OLD.security_level_id IS NOT NULL OR NEW.parent_id IS NOT NULL)
  EXECUTE FUNCTION peer_project_place_subtask();

CREATE FUNCTION peer_project_record_child_level() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id=NEW.security_level_id)
    AND EXISTS(SELECT FROM issue_types WHERE id=NEW.type_id AND subtask) THEN
    INSERT INTO peer_project_held_levels(issue_id,previous_level_id)
      SELECT NEW.id,CASE WHEN l.restricted_level_id IS NOT NULL THEN h.previous_level_id ELSE i.security_level_id END
      FROM issues i LEFT JOIN peer_project_held_levels h ON h.issue_id=i.id LEFT JOIN peer_project_passes l ON l.restricted_level_id=i.security_level_id
      WHERE i.id=NEW.parent_id
      ON CONFLICT(issue_id) DO UPDATE SET previous_level_id=excluded.previous_level_id
      WHERE peer_project_held_levels.previous_level_id IS DISTINCT FROM excluded.previous_level_id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER peer_project_record_child_level AFTER INSERT OR UPDATE OF type_id,parent_id,project_id ON issues
  FOR EACH ROW WHEN (NEW.security_level_id IS NOT NULL AND NEW.parent_id IS NOT NULL)
  EXECUTE FUNCTION peer_project_record_child_level();

-- Queue existing placements for bounded repair, including paused and disconnected passes.
CREATE TABLE peer_project_subtask_repairs(issue_id uuid PRIMARY KEY REFERENCES issues ON DELETE CASCADE);
INSERT INTO peer_project_subtask_repairs(issue_id)
  SELECT c.id FROM issues c JOIN issue_types t ON t.id=c.type_id AND t.subtask JOIN issues p ON p.id=c.parent_id
  WHERE EXISTS(SELECT FROM peer_project_passes WHERE restricted_level_id IN (c.security_level_id,p.security_level_id));
