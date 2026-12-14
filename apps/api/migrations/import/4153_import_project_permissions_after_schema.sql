-- Apply after the existing compatibility views. Older APIs enumerate their grants
-- and have no import action in their catalogue.
INSERT INTO permission_extension_actions(action,default_principals)
VALUES ('import.project',ARRAY['role:admin','role:member','sysadmin'])
ON CONFLICT (action) DO NOTHING;

WITH moved AS (
  DELETE FROM permission_rules WHERE action='import.project'
  RETURNING scheme_id,action,principals
)
INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT scheme_id,action,principals FROM moved
ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals;

INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT s.id,a.action,a.default_principals FROM permission_schemes s
CROSS JOIN permission_extension_actions a WHERE a.action='import.project'
ON CONFLICT (scheme_id,action) DO NOTHING;

CREATE OR REPLACE VIEW project_permission_rules AS
SELECT scheme_id,action,principals FROM permission_rules
UNION ALL
SELECT scheme_id,action,principals FROM permission_extension_rules
WHERE project_permission_extension_visible(action);
