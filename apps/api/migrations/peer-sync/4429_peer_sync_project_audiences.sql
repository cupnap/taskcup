ALTER TABLE peer_project_passes ADD COLUMN restricted_level_id uuid REFERENCES permission_levels ON DELETE RESTRICT,
  ADD COLUMN audience_binding uuid, ADD COLUMN audience_item text, ADD COLUMN next_audience_at timestamptz NOT NULL DEFAULT (statement_timestamp()+interval '30 seconds');
CREATE TABLE peer_project_issue_access (
  binding_id uuid PRIMARY KEY REFERENCES peer_sync_bindings ON DELETE CASCADE,
  restricted boolean NOT NULL DEFAULT true,
  kept_open boolean NOT NULL DEFAULT false
);
CREATE TABLE peer_project_attachment_access (
  binding_id uuid REFERENCES peer_sync_bindings ON DELETE CASCADE,
  remote_id text NOT NULL,
  name text NOT NULL,
  approved boolean NOT NULL DEFAULT false,
  PRIMARY KEY(binding_id,remote_id)
);
CREATE TABLE peer_project_missing_issues (
  site_id uuid REFERENCES peer_project_passes ON DELETE CASCADE,
  binding_id uuid PRIMARY KEY REFERENCES peer_sync_bindings ON DELETE CASCADE
);
CREATE INDEX peer_project_missing_by_site ON peer_project_missing_issues(site_id,binding_id);

CREATE TABLE peer_project_held_levels (
  issue_id uuid PRIMARY KEY REFERENCES issues ON DELETE CASCADE,
  previous_level_id uuid REFERENCES permission_levels ON DELETE SET NULL
);

-- A level used by a transfer follows the current project management grant, including
-- scheme edits and project reassignment, in the same transaction as the permission change.
CREATE FUNCTION peer_project_update_manager_levels() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME='permission_rules' THEN
    IF coalesce(NEW.action,OLD.action)<>'project.update' THEN RETURN NULL; END IF;
    UPDATE permission_levels l SET principals=coalesce(NEW.principals,'{}')
      FROM peer_project_passes pass,projects p
      WHERE pass.restricted_level_id=l.id AND p.id=l.project_id AND p.permission_scheme_id=coalesce(NEW.scheme_id,OLD.scheme_id);
  ELSE
    UPDATE permission_levels l SET principals=coalesce((SELECT r.principals FROM permission_rules r
      WHERE r.scheme_id=NEW.permission_scheme_id AND r.action='project.update'),'{}')
      FROM peer_project_passes pass WHERE pass.restricted_level_id=l.id AND l.project_id=NEW.id;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER peer_project_manager_rule AFTER INSERT OR UPDATE OR DELETE ON permission_rules
  FOR EACH ROW EXECUTE FUNCTION peer_project_update_manager_levels();
CREATE TRIGGER peer_project_manager_scheme AFTER UPDATE OF permission_scheme_id ON projects
  FOR EACH ROW WHEN (OLD.permission_scheme_id IS DISTINCT FROM NEW.permission_scheme_id) EXECUTE FUNCTION peer_project_update_manager_levels();
