-- Revoke individual grants. Group assignments continue to serve other group members.
CREATE FUNCTION policy_revoke_guest_admin(person uuid, include_inherited boolean)
RETURNS TABLE(project_id uuid) LANGUAGE sql AS $$
  WITH demoted AS (
    UPDATE project_members m SET role='viewer' WHERE m.user_id=person AND m.role='admin' RETURNING m.project_id
  ), removed AS (
    DELETE FROM permission_assignments a WHERE a.user_id=person AND a.role_id='admin' RETURNING a.project_id
  )
  SELECT d.project_id FROM demoted d UNION SELECT r.project_id FROM removed r
  UNION SELECT a.project_id FROM permission_assignments a JOIN permission_group_members g USING (group_id)
    WHERE include_inherited AND g.user_id=person AND a.role_id='admin'
$$;

CREATE OR REPLACE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN g.project_id IS NOT NULL AND g.project_id<>project THEN '{}'::text[]
    WHEN u.anonymous_author THEN CASE WHEN (SELECT anonymous FROM policy_settings)
      AND project NOT IN (SELECT policy_blocked_projects('anonymous'))
      AND EXISTS (SELECT FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
        WHERE p.id=project AND r.action='project.view' AND 'anyone'=ANY(r.principals))
      THEN ARRAY['anyone'] ELSE '{}'::text[] END
    ELSE CASE WHEN cardinality(subjects.tokens)>0 THEN (CASE WHEN g.project_id=project THEN array_remove(subjects.tokens,'role:admin') ELSE subjects.tokens END) || ARRAY['anyone']
      || CASE WHEN g.project_id=project THEN ARRAY['role:viewer'] ELSE '{}'::text[] END
      ELSE subjects.tokens END END
  FROM users u LEFT JOIN policy_guests g ON g.user_id=u.id
  CROSS JOIN LATERAL (SELECT account_permission_subjects(person,project,system_admin) AS tokens OFFSET 0) subjects
  WHERE u.id=person
$$;

-- The constant default tags existing guests without rewriting their rows.
ALTER TABLE policy_guests ADD COLUMN legacy_admin_cleanup boolean NOT NULL DEFAULT true;
ALTER TABLE policy_guests ALTER COLUMN legacy_admin_cleanup SET DEFAULT false;

CREATE FUNCTION policy_cleanup_legacy_guest_admin(person uuid) RETURNS void LANGUAGE sql AS $$
  WITH claimed AS (
    UPDATE policy_guests SET legacy_admin_cleanup=false
    WHERE user_id=person AND legacy_admin_cleanup
    RETURNING user_id
  )
  INSERT INTO audit_entries(actor_id,via,action,project_id,object_id,user_agent,method,route,event)
  SELECT NULL,'system','project.members.manage',revoked.project_id,g.user_id,'Taskcup','MIGRATION',
    '2056_policies_guest_admin','guestProjectAdminRevoked'
  FROM claimed g CROSS JOIN LATERAL policy_revoke_guest_admin(g.user_id,true) revoked
$$;

INSERT INTO core_backfills(name,completed_at)
SELECT 'policies.guest_admin_roles',CASE WHEN EXISTS (SELECT FROM policy_guests) THEN NULL ELSE now() END;
