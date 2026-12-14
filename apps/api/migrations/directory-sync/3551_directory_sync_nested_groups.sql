CREATE TABLE directory_sync_group_edges (
  parent_id uuid NOT NULL REFERENCES permission_groups ON DELETE CASCADE,
  child_id uuid NOT NULL REFERENCES permission_groups ON DELETE CASCADE,
  PRIMARY KEY (parent_id,child_id),
  CHECK (parent_id<>child_id)
);
CREATE INDEX directory_sync_group_parents ON directory_sync_group_edges(child_id,parent_id);

CREATE TABLE directory_sync_group_closure (
  child_id uuid NOT NULL,
  parent_id uuid NOT NULL,
  PRIMARY KEY (child_id,parent_id)
);
CREATE INDEX directory_sync_group_descendants ON directory_sync_group_closure(parent_id,child_id);

CREATE FUNCTION directory_sync_refresh_groups() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM directory_sync_group_closure;
  INSERT INTO directory_sync_group_closure(child_id,parent_id)
  WITH RECURSIVE ancestors(child_id,parent_id) AS (
    SELECT child_id,parent_id FROM directory_sync_group_edges
    UNION
    SELECT a.child_id,e.parent_id FROM ancestors a JOIN directory_sync_group_edges e ON e.child_id=a.parent_id
  ) SELECT child_id,parent_id FROM ancestors;
  IF EXISTS(SELECT FROM directory_sync_group_closure WHERE child_id=parent_id) THEN
    RAISE EXCEPTION 'Group nesting forms a cycle' USING ERRCODE='23514', CONSTRAINT='directory_sync_group_cycle';
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER directory_sync_rebuild_groups AFTER INSERT OR DELETE OR UPDATE ON directory_sync_group_edges
FOR EACH STATEMENT EXECUTE FUNCTION directory_sync_refresh_groups();

CREATE FUNCTION permission_effective_groups(person uuid) RETURNS TABLE(group_id uuid)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT group_id FROM permission_group_members WHERE user_id=person
  UNION SELECT c.parent_id FROM permission_group_members m
    JOIN directory_sync_group_closure c ON c.child_id=m.group_id WHERE m.user_id=person
$$;

CREATE VIEW permission_effective_group_members AS
  SELECT group_id,user_id FROM permission_group_members
  UNION SELECT c.parent_id,m.user_id FROM permission_group_members m
    JOIN directory_sync_group_closure c ON c.child_id=m.group_id;

CREATE OR REPLACE FUNCTION directory_group_delegable(target uuid) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT NOT EXISTS (
    SELECT FROM (
      SELECT target AS id
      UNION ALL SELECT parent_id FROM directory_sync_group_closure WHERE child_id=target
    ) lineage WHERE (
    EXISTS(SELECT FROM directory_sync_groups WHERE group_id=lineage.id)
    OR EXISTS(SELECT FROM directory_global_grant_groups WHERE group_id=lineage.id
      AND action IN ('permission-directory.users.admin','permission-directory.product.admin'))
    OR EXISTS(SELECT FROM sso_group_maps WHERE group_id=lineage.id)
    OR EXISTS(SELECT FROM sso_required_groups WHERE group_id=lineage.id)
    OR EXISTS(SELECT FROM account_security_mfa_groups WHERE group_id=lineage.id)
    OR EXISTS(SELECT FROM policy_settings p CROSS JOIN LATERAL jsonb_array_elements(p.authentication_rules) r
      WHERE r->>'groupId'=lineage.id::text)
    OR EXISTS(SELECT FROM permission_rules r WHERE r.action IN ('permissions.manage','permissions.security','project.members.manage')
      AND ('group:'||lineage.id=ANY(r.principals) OR EXISTS(
        SELECT FROM permission_assignments a JOIN projects p ON p.id=a.project_id
        WHERE a.group_id=lineage.id AND p.permission_scheme_id=r.scheme_id AND 'role:'||a.role_id=ANY(r.principals))))
    OR EXISTS(SELECT FROM permission_assignments WHERE role_id='admin' AND group_id=lineage.id)
  )
  )
$$;

CREATE OR REPLACE FUNCTION directory_actions(account users) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT ARRAY(
    SELECT p.action FROM directory_global_grants p
    WHERE (p.all_users OR (NOT account.service_account AND NOT EXISTS(SELECT FROM policy_guests WHERE user_id=account.id)
      AND EXISTS(SELECT FROM directory_global_grant_groups g JOIN permission_effective_groups(account.id) m USING(group_id)
        WHERE g.action=p.action)))
    UNION SELECT 'permission-directory.groups.delegate' WHERE NOT account.service_account
      AND NOT EXISTS(SELECT FROM policy_guests WHERE user_id=account.id)
      AND EXISTS(SELECT FROM directory_group_administrators d WHERE d.user_id=account.id AND directory_group_delegable(d.group_id))
  )
$$;

CREATE OR REPLACE FUNCTION directory_product_allowed(account users) RETURNS boolean
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT account.sysadmin OR account.service_account OR NOT (SELECT product_access_required FROM directory_policy)
    OR EXISTS(SELECT FROM policy_guests WHERE user_id=account.id)
    OR EXISTS(SELECT FROM permission_effective_groups(account.id) m JOIN permission_groups g ON g.id=m.group_id
      WHERE g.directory_product_access)
    OR EXISTS(SELECT FROM permission_effective_groups(account.id) m JOIN directory_global_grant_groups g USING(group_id)
      WHERE g.action='permission-directory.product.admin')
$$;

CREATE OR REPLACE FUNCTION account_permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN u.active AND directory_product_allowed(u) AND
    (NOT u.service_account OR service_account_in_project(person,project))
    THEN ARRAY['authenticated','user:' || u.id] ||
    (CASE WHEN system_admin AND u.sysadmin THEN ARRAY['sysadmin'] ELSE '{}'::text[] END) ||
    ARRAY(SELECT 'group:' || group_id FROM permission_effective_groups(person)) ||
    ARRAY(SELECT 'role:' || role FROM project_members WHERE project_id=project AND user_id=person
      UNION SELECT 'role:' || a.role_id FROM permission_assignments a WHERE a.project_id=project
        AND (a.user_id=person OR a.group_id IN (SELECT group_id FROM permission_effective_groups(person)))
      UNION SELECT CASE WHEN p.manifest->'scopes' ? 'project:admin' THEN 'role:admin'
        WHEN p.manifest->'scopes' ? 'write' THEN 'role:member' ELSE 'role:viewer' END
        FROM plugin_installations p WHERE u.service_account AND p.account_id=person AND p.project_ids IS NULL)
    ELSE '{}'::text[] END FROM users u WHERE u.id=person
$$;

CREATE OR REPLACE FUNCTION assigned_service_account_in_project(person uuid, project uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM project_members WHERE project_id=project AND user_id=person)
    OR EXISTS (SELECT 1 FROM permission_assignments WHERE project_id=project AND
      (user_id=person OR group_id IN (SELECT group_id FROM permission_effective_groups(person))))
    OR EXISTS (SELECT 1 FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
      WHERE p.id=project AND r.principals && (ARRAY['user:' || person] ||
        ARRAY(SELECT 'group:' || group_id FROM permission_effective_groups(person))))
$$;

CREATE OR REPLACE FUNCTION site_requires_mfa(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM permission_effective_groups(account) m
    JOIN account_security_mfa_groups p USING (group_id)
  )
$$;

CREATE OR REPLACE FUNCTION site_requires_sso(account uuid) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS(SELECT FROM permission_effective_groups(account) m JOIN sso_required_groups USING(group_id))
$$;

CREATE OR REPLACE FUNCTION policy_account_requirements(account uuid)
RETURNS TABLE(require_mfa boolean, require_sso boolean, block_tokens boolean, session_hours integer, password_length integer)
LANGUAGE sql STABLE AS $$
  SELECT coalesce(bool_or(r."requireMfa"),false),coalesce(bool_or(r."requireSso"),false),
    coalesce(bool_or(r."blockTokens"),false),min(r."sessionHours"),max(r."passwordMinLength")
  FROM policy_settings s CROSS JOIN LATERAL jsonb_to_recordset(s.authentication_rules)
    AS r("groupId" uuid,external boolean,"requireMfa" boolean,"requireSso" boolean,
         "blockTokens" boolean,"sessionHours" integer,"passwordMinLength" integer)
  WHERE r."groupId" IN (SELECT m.group_id FROM permission_effective_groups(account) m)
    OR (r.external AND EXISTS (SELECT FROM users u WHERE u.id=account AND NOT u.service_account
      AND NOT EXISTS (SELECT FROM sso_domains d WHERE d.name=split_part(u.email,'@',2) AND d.verified_at IS NOT NULL)))
$$;

CREATE OR REPLACE FUNCTION policy_revoke_guest_admin(person uuid, include_inherited boolean)
RETURNS TABLE(project_id uuid) LANGUAGE sql AS $$
  WITH demoted AS (
    UPDATE project_members m SET role='viewer' WHERE m.user_id=person AND m.role='admin' RETURNING m.project_id
  ), removed AS (
    DELETE FROM permission_assignments a WHERE a.user_id=person AND a.role_id='admin' RETURNING a.project_id
  )
  SELECT d.project_id FROM demoted d UNION SELECT r.project_id FROM removed r
  UNION SELECT a.project_id FROM permission_assignments a JOIN permission_effective_groups(person) g USING (group_id)
    WHERE include_inherited AND a.role_id='admin'
$$;

CREATE OR REPLACE FUNCTION policy_group_sessions() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE accounts uuid[];
BEGIN
  SELECT array_agg(DISTINCT user_id) INTO accounts FROM new_members;
  IF accounts IS NOT NULL THEN PERFORM policy_limit_sessions(accounts); END IF;
  RETURN NULL;
END $$;
