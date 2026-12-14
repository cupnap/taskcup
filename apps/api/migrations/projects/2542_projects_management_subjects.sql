CREATE FUNCTION project_management_subjects(subjects text[], management text, access_mode text, implicit_role boolean)
RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN management='team' THEN array_remove(array_remove(subjects,'authenticated'),'anyone') ||
    CASE WHEN implicit_role AND access_mode<>'private' AND 'authenticated'=ANY(subjects)
      AND NOT EXISTS (SELECT FROM unnest(subjects) subject WHERE subject LIKE 'role:%')
    THEN ARRAY[CASE access_mode WHEN 'open' THEN 'role:member' ELSE 'role:viewer' END]
    ELSE '{}'::text[] END
    ELSE subjects END
$$;

CREATE OR REPLACE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p.trashed_at IS NOT NULL THEN '{}'::text[]
    WHEN p.management='team' THEN project_management_subjects(base_project_permission_subjects(person,project,system_admin),p.management,p.access_mode,
      EXISTS (SELECT FROM users u WHERE u.id=person AND NOT u.service_account))
    ELSE base_project_permission_subjects(person,project,system_admin) END
    FROM (SELECT project) target LEFT JOIN projects p ON p.id=target.project
$$;
