-- A reporter identity supports the existing non-null issue and history FKs.
-- It is created only after administrator opt-in, has no mailbox and can never log in.
ALTER TABLE users ADD COLUMN anonymous_author boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT anonymous_author_inactive CHECK (NOT anonymous_author OR
    (NOT active AND NOT sysadmin AND password_hash IS NULL AND NOT service_account));
CREATE UNIQUE INDEX users_anonymous_author ON users(anonymous_author) WHERE anonymous_author;
CREATE FUNCTION policy_create_visitor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.anonymous AND NOT OLD.anonymous THEN
    INSERT INTO users(email,name,active,anonymous_author)
      VALUES ('visitor:'||gen_random_uuid()::text,'Анонимный посетитель',false,true)
      ON CONFLICT (anonymous_author) WHERE anonymous_author DO NOTHING;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER policy_enable_visitor AFTER UPDATE OF anonymous ON policy_settings
  FOR EACH ROW EXECUTE FUNCTION policy_create_visitor();

ALTER FUNCTION permission_subjects(uuid,uuid,boolean) RENAME TO account_permission_subjects;
CREATE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN g.project_id IS NOT NULL AND g.project_id<>project THEN '{}'::text[]
    WHEN u.anonymous_author THEN CASE WHEN (SELECT anonymous FROM policy_settings)
      AND project NOT IN (SELECT policy_blocked_projects('anonymous'))
      AND EXISTS (SELECT FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
        WHERE p.id=project AND r.action='project.view' AND 'anyone'=ANY(r.principals))
      THEN ARRAY['anyone'] ELSE '{}'::text[] END
    ELSE CASE WHEN cardinality(subjects.tokens)>0 THEN subjects.tokens || ARRAY['anyone']
      || CASE WHEN g.project_id=project THEN ARRAY['role:viewer'] ELSE '{}'::text[] END
      ELSE subjects.tokens END END
  FROM users u LEFT JOIN policy_guests g ON g.user_id=u.id
  CROSS JOIN LATERAL (SELECT account_permission_subjects(person,project,system_admin) AS tokens OFFSET 0) subjects
  WHERE u.id=person
$$;

ALTER TABLE query_saved_filters DROP CONSTRAINT query_saved_filters_share_kind_check,
  ADD CHECK (share_kind IN ('private','all','project','group','public'));
ALTER TABLE dashboards DROP CONSTRAINT dashboards_check,
  ADD CHECK (
    (share_kind IN ('private','all','public') AND project_id IS NULL AND group_id IS NULL)
    OR (share_kind='project' AND project_id IS NOT NULL AND group_id IS NULL)
    OR (share_kind='group' AND project_id IS NULL AND group_id IS NOT NULL)
  );
