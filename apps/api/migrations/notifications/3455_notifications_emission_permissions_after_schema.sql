-- taskcup:requires 3972
CREATE OR REPLACE FUNCTION project_permission_extension_visible(permission_name text) RETURNS boolean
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
    WHEN permission_name='notification.event.emit'
      THEN coalesce(current_setting('taskcup.notification_permissions',true),'off')='on'
    WHEN permission_name IN ('site-export.project.view','site-export.project.manage')
      THEN coalesce(current_setting('taskcup.site_export_permissions',true),'off')='on'
    ELSE true
  END
$$;

INSERT INTO permission_extension_actions(action,default_principals)
VALUES ('notification.event.emit',ARRAY['role:admin','role:member','sysadmin'])
ON CONFLICT (action) DO NOTHING;

WITH moved AS (
  DELETE FROM permission_rules WHERE action='notification.event.emit'
  RETURNING scheme_id,action,principals
)
INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT scheme_id,action,principals FROM moved
ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals;

INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT s.id,a.action,a.default_principals FROM permission_schemes s
CROSS JOIN permission_extension_actions a WHERE a.action='notification.event.emit'
ON CONFLICT (scheme_id,action) DO NOTHING;
