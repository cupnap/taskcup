-- A service principal needs a project assignment before general authenticated,
-- author or assignee rules apply. A named grant to the bot or its group also counts.
CREATE FUNCTION service_account_in_project(person uuid, project uuid) RETURNS boolean
LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM project_members WHERE project_id=project AND user_id=person)
    OR EXISTS (SELECT 1 FROM permission_assignments WHERE project_id=project AND
      (user_id=person OR group_id IN (SELECT group_id FROM permission_group_members WHERE user_id=person)))
    OR EXISTS (SELECT 1 FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
      WHERE p.id=project AND r.principals && (ARRAY['user:' || person] ||
        ARRAY(SELECT 'group:' || group_id FROM permission_group_members WHERE user_id=person)))
$$;

CREATE OR REPLACE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN u.active AND (NOT u.service_account OR service_account_in_project(person,project))
    THEN ARRAY['authenticated','user:' || u.id] ||
    (CASE WHEN system_admin AND u.sysadmin THEN ARRAY['sysadmin'] ELSE '{}'::text[] END) ||
    ARRAY(SELECT 'group:' || group_id FROM permission_group_members WHERE user_id=person) ||
    ARRAY(SELECT 'role:' || role FROM project_members WHERE project_id=project AND user_id=person
      UNION SELECT 'role:' || a.role_id FROM permission_assignments a WHERE a.project_id=project
        AND (a.user_id=person OR a.group_id IN (SELECT group_id FROM permission_group_members WHERE user_id=person)))
    ELSE '{}'::text[] END FROM users u WHERE u.id=person
$$;
