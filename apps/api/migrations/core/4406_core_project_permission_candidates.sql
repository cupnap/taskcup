-- An overestimate of projects worth checking. The permission rule and
-- project-local subjects still decide whether the action is granted.
CREATE FUNCTION permission_project_candidates(person uuid, system_admin boolean, wanted text, contextual boolean)
RETURNS uuid[] LANGUAGE plpgsql STABLE PARALLEL SAFE AS $$
DECLARE
  small_site uuid[];
BEGIN
  -- Resolving grants costs more than checking every project of a small site.
  small_site := ARRAY(SELECT id FROM projects LIMIT 65);
  IF cardinality(small_site)<=64 THEN
    RETURN small_site;
  END IF;
  RETURN (
  WITH account AS MATERIALIZED (
    SELECT u.anonymous_author AS visitor, u.service_account AS service, g.project_id AS guest_project,
      CASE WHEN g.user_id IS NOT NULL OR u.service_account THEN '{}'::text[]
        WHEN u.anonymous_author THEN ARRAY['anyone']
        ELSE permission_subjects(person,NULL::uuid,system_admin) END AS tokens
    FROM users u LEFT JOIN policy_guests g ON g.user_id=u.id
    WHERE u.id=person AND (u.anonymous_author OR u.active AND directory_product_allowed(u))
  ), groups AS MATERIALIZED (
    SELECT g.group_id FROM account a CROSS JOIN LATERAL permission_effective_groups(person) g
    WHERE a.guest_project IS NULL AND NOT a.visitor AND (a.service OR cardinality(a.tokens)>0)
  ), schemes AS MATERIALIZED (
    SELECT r.scheme_id, r.principals && (array_remove(array_remove(a.tokens,'authenticated'),'anyone') || relationship.tokens) AS include_team
    FROM account a CROSS JOIN LATERAL (
      SELECT CASE WHEN contextual AND NOT a.visitor THEN ARRAY['author','assignee'] ELSE '{}'::text[] END AS tokens
    ) relationship
    JOIN project_permission_rules r ON r.action=wanted AND r.principals && (a.tokens || relationship.tokens)
    WHERE a.guest_project IS NULL AND NOT a.service AND cardinality(a.tokens)>0
    UNION
    -- A named grant on any action can admit a service account to the project.
    SELECT r.scheme_id, true FROM account a JOIN project_permission_rules r ON r.principals &&
      (ARRAY['user:'||person] || ARRAY(SELECT 'group:'||group_id FROM groups))
    WHERE a.service AND a.guest_project IS NULL
  )
  SELECT ARRAY(
    SELECT guest_project FROM account WHERE guest_project IS NOT NULL
    UNION
    SELECT m.project_id FROM account a JOIN project_members m ON m.user_id=person
    WHERE a.guest_project IS NULL AND NOT a.visitor AND (a.service OR cardinality(a.tokens)>0)
    UNION
    SELECT r.project_id FROM account a JOIN permission_assignments r ON r.user_id=person
    WHERE a.guest_project IS NULL AND NOT a.visitor AND (a.service OR cardinality(a.tokens)>0)
    UNION
    SELECT r.project_id FROM groups g JOIN permission_assignments r USING(group_id)
    UNION
    SELECT p.id FROM schemes s CROSS JOIN LATERAL (
      SELECT id FROM projects WHERE permission_scheme_id=s.scheme_id OFFSET 0
    ) p WHERE s.include_team
    UNION
    -- Team-managed projects strip the two public principals before applying
    -- their rules. Seek only company projects for a public-only match.
    SELECT p.id FROM schemes s CROSS JOIN LATERAL (
      SELECT id FROM projects WHERE permission_scheme_id=s.scheme_id AND management='company' OFFSET 0
    ) p WHERE NOT s.include_team
    UNION
    SELECT p.id FROM account a JOIN projects p ON p.management='team' AND p.access_mode<>'private'
    JOIN project_permission_rules r ON r.scheme_id=p.permission_scheme_id AND r.action=wanted
      AND r.principals && ARRAY[CASE p.access_mode WHEN 'open' THEN 'role:member' ELSE 'role:viewer' END]
    WHERE a.guest_project IS NULL AND NOT a.service AND 'authenticated'=ANY(a.tokens)
    UNION
    SELECT p.id FROM projects p
    WHERE EXISTS (SELECT FROM account a JOIN plugin_installations i ON i.account_id=person
      WHERE a.service AND a.guest_project IS NULL AND i.enabled AND i.project_ids IS NULL)
  )
);
END $$;

CREATE OR REPLACE FUNCTION permission_subjects_for_projects(person uuid, candidates uuid[], system_admin boolean)
RETURNS TABLE(project_id uuid, tokens text[]) LANGUAGE sql STABLE PARALLEL SAFE AS $$
  WITH scope AS MATERIALIZED (
    -- Estimating unnest's row count would otherwise execute a stable candidate
    -- lookup while planning. A subquery in the argument would prevent inlining.
    SELECT DISTINCT id FROM unnest((SELECT candidates)) candidate(id) WHERE id IS NOT NULL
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
