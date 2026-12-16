ALTER TABLE peer_project_passes ADD COLUMN source_resource_id text;

ALTER TABLE peer_project_issue_versions
  ADD COLUMN local_remainder_hash text,
  ADD COLUMN source_creator jsonb,
  ADD COLUMN source_priority jsonb;

UPDATE peer_project_issue_versions v SET local_remainder_hash=md5(jsonb_build_array(i.type_id,i.assignee_id,i.parent_id,
  i.author_id,i.deleted_at,i.archived_at,i.security_level_id)::text)
FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id
WHERE b.id=v.binding_id AND v.local_hash=md5(jsonb_build_array(i.title,i.description,i.description_doc,i.status_id,i.type_id,
  i.priority_id,i.due_date,i.assignee_id,i.parent_id,i.labels,i.author_id,i.deleted_at,i.archived_at,i.security_level_id)::text);

CREATE TABLE peer_project_issue_keys (
  binding_id uuid NOT NULL REFERENCES peer_sync_bindings ON DELETE CASCADE,
  site_id uuid NOT NULL REFERENCES peer_project_passes ON DELETE CASCADE,
  remote_key text NOT NULL,
  PRIMARY KEY(binding_id,remote_key)
);
CREATE INDEX peer_project_issue_keys_lookup ON peer_project_issue_keys(site_id,remote_key);

INSERT INTO peer_project_issue_keys(binding_id,site_id,remote_key)
SELECT b.id,b.site_id,b.remote_key FROM peer_sync_bindings b
JOIN peer_project_issue_versions v ON v.binding_id=b.id
JOIN peer_project_passes p ON p.site_id=b.site_id WHERE b.remote_key IS NOT NULL;

CREATE FUNCTION peer_project_remember_issue_keys() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  target_project uuid;
  local_number integer;
  alias_number bigint;
BEGIN
  IF EXISTS(SELECT FROM peer_project_issue_versions WHERE binding_id=NEW.id) THEN
    INSERT INTO peer_project_issue_keys(binding_id,site_id,remote_key)
    SELECT NEW.id,NEW.site_id,key FROM unnest(ARRAY[OLD.remote_key,NEW.remote_key]) keys(key)
    WHERE key IS NOT NULL ON CONFLICT DO NOTHING;
    alias_number := substring(NEW.remote_key from '^[A-Z][A-Z0-9_]*-([1-9][0-9]{0,9})$')::bigint;
    IF alias_number<=2147483647 THEN
      SELECT p.id,i.number INTO target_project,local_number
      FROM peer_sites s JOIN projects p ON p.id=s.project_id JOIN issues i ON i.id=NEW.issue_id AND i.project_id=p.id
      WHERE s.id=NEW.site_id AND p.key=split_part(NEW.remote_key,'-',1);
      IF target_project IS NOT NULL AND alias_number<>local_number THEN
        PERFORM FROM issue_counters WHERE project_id=target_project FOR UPDATE;
        INSERT INTO issue_ops_key_aliases(project_id,number,issue_id)
        SELECT target_project,alias_number,NEW.issue_id
        WHERE NOT EXISTS(SELECT FROM issues WHERE project_id=target_project AND number=alias_number)
        ON CONFLICT DO NOTHING;
        IF FOUND THEN
          UPDATE issue_counters SET last_number=greatest(last_number,alias_number) WHERE project_id=target_project;
        END IF;
      END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER peer_project_remember_issue_keys AFTER UPDATE OF remote_key ON peer_sync_bindings
  FOR EACH ROW WHEN (OLD.remote_key IS DISTINCT FROM NEW.remote_key)
  EXECUTE FUNCTION peer_project_remember_issue_keys();

CREATE INDEX peer_project_links_waiting_from ON peer_project_links(remote_from,site_id)
  WHERE NOT ready AND NOT applied;
CREATE INDEX peer_project_links_waiting_to ON peer_project_links(remote_to,site_id)
  WHERE NOT ready AND NOT applied;
CREATE INDEX peer_sync_bindings_synced_remote_identity ON peer_sync_bindings(remote_id,site_id)
  WHERE state='synced';
