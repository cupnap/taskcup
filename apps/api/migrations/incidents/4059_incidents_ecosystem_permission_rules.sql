CREATE TABLE IF NOT EXISTS permission_extension_actions (
  action text PRIMARY KEY,
  default_principals text[] NOT NULL
);

CREATE TABLE IF NOT EXISTS permission_extension_rules (
  scheme_id uuid NOT NULL REFERENCES permission_schemes ON DELETE CASCADE,
  action text NOT NULL REFERENCES permission_extension_actions,
  principals text[] NOT NULL,
  PRIMARY KEY (scheme_id,action)
);

CREATE OR REPLACE VIEW project_permission_rules AS
SELECT scheme_id,action,principals FROM permission_rules
UNION ALL
SELECT scheme_id,action,principals FROM permission_extension_rules
WHERE action NOT IN ('crm.manage','crm.use','crm.notes.view','incidents.manage',
  'incidents.zoom.manage','peer-sync.manage','peer-sync.view')
  OR current_setting('taskcup.ecosystem_permissions',true)='on';

CREATE OR REPLACE FUNCTION seed_permission_extension_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO permission_extension_rules(scheme_id,action,principals)
  SELECT NEW.id,action,default_principals FROM permission_extension_actions;
  RETURN NEW;
END;
$$;

-- Old replicas still create schemes directly while both versions share the database.
CREATE OR REPLACE TRIGGER seed_permission_extension_rules AFTER INSERT ON permission_schemes
FOR EACH ROW EXECUTE FUNCTION seed_permission_extension_rules();

CREATE OR REPLACE FUNCTION remove_permission_extension_principal() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE principal text := TG_ARGV[0] || ':' || OLD.id;
BEGIN
  WITH changed AS (
    UPDATE permission_extension_rules SET principals=array_remove(principals,principal)
    WHERE principal=ANY(principals) RETURNING scheme_id
  )
  UPDATE permission_schemes SET version=version+1 WHERE id IN (SELECT scheme_id FROM changed);
  RETURN OLD;
END;
$$;

CREATE OR REPLACE TRIGGER remove_group_permission_extension AFTER DELETE ON permission_groups
FOR EACH ROW EXECUTE FUNCTION remove_permission_extension_principal('group');
CREATE OR REPLACE TRIGGER remove_role_permission_extension AFTER DELETE ON permission_roles
FOR EACH ROW EXECUTE FUNCTION remove_permission_extension_principal('role');

-- Store the ecosystem grants for both images, even when a previous image creates a scheme.
-- Move the grants written by earlier ecosystem releases, including explicit denials.
INSERT INTO permission_extension_actions(action,default_principals)
VALUES ('crm.manage',ARRAY['role:admin','sysadmin']),
       ('crm.use',ARRAY['role:admin','role:member','sysadmin']),
       ('crm.notes.view',ARRAY['role:admin','role:member','sysadmin']),
       ('incidents.manage',ARRAY['role:admin','sysadmin']),
       ('incidents.zoom.manage',ARRAY['role:admin','role:member','sysadmin']),
       ('peer-sync.manage',ARRAY['role:admin','sysadmin']),
       ('peer-sync.view',ARRAY['role:admin','role:member','role:viewer','sysadmin'])
ON CONFLICT (action) DO NOTHING;

WITH moved AS (
  DELETE FROM permission_rules r USING permission_extension_actions a
  WHERE r.action=a.action AND r.action IN ('crm.manage','crm.use','crm.notes.view','incidents.manage',
    'incidents.zoom.manage','peer-sync.manage','peer-sync.view')
  RETURNING r.scheme_id,r.action,r.principals
)
INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT scheme_id,action,principals FROM moved
ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals;

-- A grant to a named service account or its group also establishes project membership.
CREATE OR REPLACE FUNCTION assigned_service_account_in_project(person uuid, project uuid) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT EXISTS (SELECT 1 FROM project_members WHERE project_id=project AND user_id=person)
    OR EXISTS (SELECT 1 FROM permission_assignments WHERE project_id=project AND
      (user_id=person OR group_id IN (SELECT group_id FROM permission_effective_groups(person))))
    OR EXISTS (SELECT 1 FROM projects p JOIN project_permission_rules r ON r.scheme_id=p.permission_scheme_id
      WHERE p.id=project AND r.principals && (ARRAY['user:' || person] ||
        ARRAY(SELECT 'group:' || group_id FROM permission_effective_groups(person))))
$$;
