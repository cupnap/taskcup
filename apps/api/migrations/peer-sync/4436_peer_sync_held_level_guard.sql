-- Bulk edits and scheme migrations also write issues directly. The recorded hold
-- must be released by the transfer before its managed level can be replaced.
CREATE FUNCTION peer_project_guard_held_level() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS(SELECT FROM peer_project_held_levels h JOIN permission_levels l ON l.id=OLD.security_level_id
      WHERE h.issue_id=OLD.id AND l.system_managed) THEN
    RAISE EXCEPTION 'Source access controls this issue security level' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER peer_project_held_level_guard BEFORE UPDATE OF security_level_id ON issues
  FOR EACH ROW WHEN (OLD.security_level_id IS DISTINCT FROM NEW.security_level_id AND OLD.security_level_id IS NOT NULL)
  EXECUTE FUNCTION peer_project_guard_held_level();
