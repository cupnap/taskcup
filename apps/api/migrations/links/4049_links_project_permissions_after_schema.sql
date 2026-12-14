-- Keep new grants out of the catalogue enumerated by the previous API image.
INSERT INTO permission_extension_actions(action,default_principals)
VALUES ('links.issue.manage',ARRAY['role:admin','role:member','sysadmin']),
       ('links.pages.view',ARRAY['role:admin','role:member','role:viewer','sysadmin']),
       ('links.pages.manage',ARRAY['role:admin','sysadmin'])
ON CONFLICT (action) DO NOTHING;

WITH moved AS (
  DELETE FROM permission_rules
  WHERE action IN ('links.issue.manage','links.pages.view','links.pages.manage')
  RETURNING scheme_id,action,principals
)
INSERT INTO permission_extension_rules(scheme_id,action,principals)
SELECT scheme_id,action,principals FROM moved
ON CONFLICT (scheme_id,action) DO NOTHING;

CREATE OR REPLACE VIEW project_permission_rules AS
SELECT scheme_id,action,principals FROM permission_rules
UNION ALL
SELECT scheme_id,action,principals FROM permission_extension_rules
WHERE project_permission_extension_visible(action);
