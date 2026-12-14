CREATE FUNCTION permission_subjects_for_projects(person uuid, candidates uuid[], system_admin boolean)
RETURNS TABLE(project_id uuid, tokens text[]) LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH scope AS MATERIALIZED (
    SELECT DISTINCT id FROM unnest(candidates) candidate(id) WHERE id IS NOT NULL
  ), directory AS MATERIALIZED (
    -- For regular accounts a null project resolves the shared principals.
    -- Visitors, guests and service accounts have project-specific admission.
    SELECT permission_subjects(person,NULL::uuid,system_admin) AS tokens
    FROM users u WHERE u.id=person AND NOT u.anonymous_author AND NOT u.service_account
      AND NOT EXISTS (SELECT FROM policy_guests g WHERE g.user_id=u.id)
  ), membership AS MATERIALIZED (
    SELECT g.group_id FROM directory d CROSS JOIN LATERAL permission_effective_groups(person) g
    WHERE cardinality(d.tokens)>0
  ), roles AS (
    SELECT r.project_id,array_agg(DISTINCT r.role) AS tokens FROM (
      SELECT s.id AS project_id,'role:' || m.role AS role
      FROM directory d CROSS JOIN scope s JOIN project_members m ON m.project_id=s.id AND m.user_id=person
      WHERE cardinality(d.tokens)>0
      UNION ALL
      SELECT s.id,'role:' || a.role_id
      FROM directory d CROSS JOIN scope s JOIN permission_assignments a ON a.project_id=s.id
      WHERE cardinality(d.tokens)>0 AND (a.user_id=person OR a.group_id IN (SELECT group_id FROM membership))
    ) r GROUP BY r.project_id
  )
  SELECT s.id,CASE WHEN p.trashed_at IS NOT NULL THEN '{}'::text[]
    WHEN d.tokens IS NULL THEN permission_subjects(person,s.id,system_admin)
    WHEN cardinality(d.tokens)=0 THEN d.tokens
    ELSE project_management_subjects(d.tokens || coalesce(roles.tokens,'{}'::text[]),p.management,p.access_mode,true) END
  FROM scope s JOIN projects p ON p.id=s.id LEFT JOIN directory d ON true LEFT JOIN roles ON roles.project_id=s.id
$$;
