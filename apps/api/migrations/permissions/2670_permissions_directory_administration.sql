ALTER TABLE permission_groups
  ADD COLUMN directory_default_access boolean NOT NULL DEFAULT false,
  ADD COLUMN directory_product_access boolean NOT NULL DEFAULT false;
ALTER TABLE directory_policy ADD COLUMN product_access_required boolean NOT NULL DEFAULT false;

CREATE TABLE permission_group_aliases (
  name text PRIMARY KEY,
  group_id uuid NOT NULL REFERENCES permission_groups ON DELETE CASCADE
);
CREATE INDEX permission_group_aliases_by_group ON permission_group_aliases(group_id);

CREATE TABLE directory_global_grants (
  action text PRIMARY KEY,
  all_users boolean NOT NULL DEFAULT false
);

INSERT INTO directory_global_grants VALUES
  ('permission-directory.people.browse',true),
  ('permission-directory.shared.create',true),
  ('permission-directory.bulk.change',true),
  ('permission-directory.subscriptions.manage',true),
  ('permission-directory.users.admin',false),
  ('permission-directory.product.admin',false);
ALTER TABLE directory_global_grants ADD CHECK (
  NOT all_users OR action NOT IN ('permission-directory.users.admin','permission-directory.product.admin')
);
CREATE TABLE directory_global_grant_groups (
  action text NOT NULL REFERENCES directory_global_grants ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES permission_groups ON DELETE CASCADE,
  PRIMARY KEY (action,group_id)
);
CREATE INDEX directory_global_grant_groups_by_group ON directory_global_grant_groups(group_id,action);

CREATE TABLE directory_group_administrators (
  group_id uuid NOT NULL REFERENCES permission_groups ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY(group_id,user_id)
);
CREATE INDEX directory_group_administrators_by_user ON directory_group_administrators(user_id,group_id);

CREATE FUNCTION directory_group_delegable(target uuid) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT NOT (
    EXISTS(SELECT FROM directory_global_grant_groups WHERE group_id=target
      AND action IN ('permission-directory.users.admin','permission-directory.product.admin'))
    OR EXISTS(SELECT FROM sso_group_maps WHERE group_id=target)
    OR EXISTS(SELECT FROM sso_required_groups WHERE group_id=target)
    OR EXISTS(SELECT FROM account_security_mfa_groups WHERE group_id=target)
    OR EXISTS(SELECT FROM policy_settings p CROSS JOIN LATERAL jsonb_array_elements(p.authentication_rules) r
      WHERE r->>'groupId'=target::text)
    OR EXISTS(SELECT FROM permission_rules r WHERE r.action IN ('permissions.manage','permissions.security','project.members.manage')
      AND ('group:'||target=ANY(r.principals) OR EXISTS(
        SELECT FROM permission_assignments a JOIN projects p ON p.id=a.project_id
        WHERE a.group_id=target AND p.permission_scheme_id=r.scheme_id AND 'role:'||a.role_id=ANY(r.principals))))
    OR EXISTS(SELECT FROM permission_assignments WHERE role_id='admin' AND group_id=target)
  )
$$;

CREATE FUNCTION directory_add_default_groups(account uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO permission_group_members(group_id,user_id)
  SELECT g.id,u.id FROM permission_groups g CROSS JOIN users u
  WHERE g.directory_default_access AND u.id=account AND u.active AND NOT u.service_account AND NOT u.sysadmin
    AND NOT EXISTS (SELECT FROM policy_guests WHERE user_id=account)
    AND directory_group_delegable(g.id)
  ORDER BY g.id ON CONFLICT DO NOTHING
$$;

CREATE FUNCTION directory_actions(account users) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT p.action FROM directory_global_grants p
    WHERE (p.all_users OR (NOT account.service_account AND NOT EXISTS(SELECT FROM policy_guests WHERE user_id=account.id)
      AND EXISTS(SELECT FROM directory_global_grant_groups g JOIN permission_group_members m USING(group_id)
        WHERE g.action=p.action AND m.user_id=account.id)))
    UNION SELECT 'permission-directory.groups.delegate' WHERE NOT account.service_account
      AND NOT EXISTS(SELECT FROM policy_guests WHERE user_id=account.id)
      AND EXISTS(SELECT FROM directory_group_administrators d WHERE d.user_id=account.id AND directory_group_delegable(d.group_id))
  )
$$;

CREATE FUNCTION directory_product_allowed(account users) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT account.sysadmin OR account.service_account OR NOT (SELECT product_access_required FROM directory_policy)
    OR EXISTS(SELECT FROM policy_guests WHERE user_id=account.id)
    OR EXISTS(SELECT FROM permission_group_members m JOIN permission_groups g ON g.id=m.group_id
      WHERE m.user_id=account.id AND g.directory_product_access)
    OR EXISTS(SELECT FROM permission_group_members m JOIN directory_global_grant_groups g USING(group_id)
      WHERE m.user_id=account.id AND g.action='permission-directory.product.admin')
$$;

CREATE OR REPLACE FUNCTION account_permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN u.active AND directory_product_allowed(u) AND
    (NOT u.service_account OR service_account_in_project(person,project))
    THEN ARRAY['authenticated','user:' || u.id] ||
    (CASE WHEN system_admin AND u.sysadmin THEN ARRAY['sysadmin'] ELSE '{}'::text[] END) ||
    ARRAY(SELECT 'group:' || group_id FROM permission_group_members WHERE user_id=person) ||
    ARRAY(SELECT 'role:' || role FROM project_members WHERE project_id=project AND user_id=person
      UNION SELECT 'role:' || a.role_id FROM permission_assignments a WHERE a.project_id=project
        AND (a.user_id=person OR a.group_id IN (SELECT group_id FROM permission_group_members WHERE user_id=person))
      UNION SELECT CASE WHEN p.manifest->'scopes' ? 'project:admin' THEN 'role:admin'
        WHEN p.manifest->'scopes' ? 'write' THEN 'role:member' ELSE 'role:viewer' END
        FROM plugin_installations p WHERE u.service_account AND p.account_id=person AND p.project_ids IS NULL)
    ELSE '{}'::text[] END FROM users u WHERE u.id=person
$$;
