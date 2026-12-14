CREATE FUNCTION project_permission_extension_visible(permission_name text) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN permission_name IN ('links.issue.manage','links.pages.view','links.pages.manage')
      THEN coalesce(current_setting('taskcup.link_permissions',true),'off')='on'
    WHEN permission_name IN ('crm.manage','crm.use','crm.notes.view','incidents.manage',
      'incidents.zoom.manage','peer-sync.manage','peer-sync.view')
      THEN coalesce(current_setting('taskcup.ecosystem_permissions',true),'off')='on'
    WHEN permission_name='import.project'
      THEN coalesce(current_setting('taskcup.import_permissions',true),'off')='on'
    WHEN permission_name IN ('categories.view','categories.manage','goals.view','goals.manage',
      'goals.edit','goals.publish','goals.follow','workflow.approval.vote')
      THEN coalesce(current_setting('taskcup.business_permissions',true),'off')='on'
    ELSE true
  END
$$;

-- Keep grants unknown to the running previous image out of its action catalogue.
CREATE OR REPLACE VIEW project_permission_rules AS
SELECT scheme_id,action,principals FROM permission_rules
UNION ALL
SELECT scheme_id,action,principals FROM permission_extension_rules
WHERE project_permission_extension_visible(action);

INSERT INTO permission_extension_actions(action,default_principals) VALUES
  ('categories.view',ARRAY['role:admin','role:member','role:viewer','sysadmin']),
  ('categories.manage',ARRAY['role:admin','sysadmin']),
  ('goals.view',ARRAY['role:admin','role:member','role:viewer','sysadmin']),
  ('goals.manage',ARRAY['role:admin','sysadmin']),
  ('goals.edit',ARRAY['role:admin','role:member','role:viewer','sysadmin']),
  ('goals.publish',ARRAY['role:admin','role:member','sysadmin']),
  ('goals.follow',ARRAY['role:admin','role:member','role:viewer','sysadmin']),
  ('workflow.approval.vote',ARRAY['role:admin','role:member','role:viewer','sysadmin'])
ON CONFLICT (action) DO NOTHING;

WITH moved AS (
  DELETE FROM permission_rules WHERE action IN ('categories.view','categories.manage','goals.view','goals.manage',
    'goals.edit','goals.publish','goals.follow','workflow.approval.vote')
  RETURNING scheme_id,action,principals
)
INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT scheme_id,action,principals FROM moved
ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals;
