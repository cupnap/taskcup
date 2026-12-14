-- taskcup:requires 3972
INSERT INTO permission_extension_actions(action,default_principals) VALUES
  ('site-export.project.view',ARRAY['role:admin']),
  ('site-export.project.manage',ARRAY['role:admin'])
ON CONFLICT (action) DO NOTHING;

WITH moved AS (
  DELETE FROM permission_rules WHERE action IN ('site-export.project.view','site-export.project.manage')
  RETURNING scheme_id,action,principals
)
INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT scheme_id,action,principals FROM moved
ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals;

INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT s.id,a.action,a.default_principals FROM permission_schemes s
CROSS JOIN permission_extension_actions a WHERE a.action IN ('site-export.project.view','site-export.project.manage')
ON CONFLICT (scheme_id,action) DO NOTHING;
