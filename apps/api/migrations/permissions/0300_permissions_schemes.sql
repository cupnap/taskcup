CREATE TABLE permission_roles (
  id text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  name text NOT NULL UNIQUE
);
INSERT INTO permission_roles VALUES ('admin','Администратор'),('member','Участник'),('viewer','Наблюдатель');
CREATE TABLE permission_groups (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE);
CREATE TABLE permission_group_members (
  group_id uuid REFERENCES permission_groups ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (group_id,user_id)
);
CREATE INDEX permission_groups_by_user ON permission_group_members(user_id,group_id);
CREATE TABLE permission_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  role_id text NOT NULL REFERENCES permission_roles,
  user_id uuid REFERENCES users ON DELETE CASCADE,
  group_id uuid REFERENCES permission_groups ON DELETE CASCADE,
  CHECK (num_nonnulls(user_id,group_id)=1),
  UNIQUE NULLS NOT DISTINCT (project_id,role_id,user_id,group_id)
);
CREATE TABLE permission_schemes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL UNIQUE,
  version integer NOT NULL DEFAULT 1
);
INSERT INTO permission_schemes(id,name) VALUES ('00000000-0000-4000-8000-000000000001','По умолчанию');
ALTER TABLE projects ADD COLUMN permission_scheme_id uuid NOT NULL REFERENCES permission_schemes
  DEFAULT '00000000-0000-4000-8000-000000000001';
CREATE INDEX projects_by_permission_scheme ON projects(permission_scheme_id);
CREATE TABLE permission_rules (
  scheme_id uuid REFERENCES permission_schemes ON DELETE CASCADE,
  action text NOT NULL, principals text[] NOT NULL,
  PRIMARY KEY (scheme_id,action)
);
INSERT INTO permission_rules SELECT '00000000-0000-4000-8000-000000000001',a,principals FROM (VALUES
  (ARRAY['issue.view','project.view'],ARRAY['role:admin','role:member','role:viewer']),
  (ARRAY['project.members.view','project.settings.view'],ARRAY['role:admin','role:member','role:viewer','sysadmin']),
  (ARRAY['project.members.manage','project.update'],ARRAY['role:admin','sysadmin']),
  (ARRAY['issue.create','issue.edit','issue.assign','issue.transition','issue.comment','issue.attach','link.manage','comment.edit.own'],ARRAY['role:admin','role:member']),
  (ARRAY['issue.delete','comment.edit.any','permissions.manage','permissions.security'],ARRAY['role:admin'])
) defaults(actions,principals) CROSS JOIN LATERAL unnest(actions) a;

CREATE TABLE permission_levels (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL, principals text[] NOT NULL, UNIQUE(project_id,name), UNIQUE(project_id,id)
);
ALTER TABLE issues ADD COLUMN security_level_id uuid,
  ADD FOREIGN KEY(project_id,security_level_id) REFERENCES permission_levels(project_id,id);
CREATE INDEX issues_by_security_level ON issues(security_level_id) WHERE security_level_id IS NOT NULL;

-- Include the original roster so upgrades and legacy membership writes apply immediately.
CREATE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE AS $$
  SELECT CASE WHEN u.active THEN ARRAY['authenticated','user:' || u.id] ||
    (CASE WHEN system_admin AND u.sysadmin THEN ARRAY['sysadmin'] ELSE '{}'::text[] END) ||
    ARRAY(SELECT 'group:' || group_id FROM permission_group_members WHERE user_id=person) ||
    ARRAY(SELECT 'role:' || role FROM project_members WHERE project_id=project AND user_id=person
      UNION SELECT 'role:' || a.role_id FROM permission_assignments a WHERE a.project_id=project
        AND (a.user_id=person OR a.group_id IN (SELECT group_id FROM permission_group_members WHERE user_id=person)))
    ELSE '{}'::text[] END FROM users u WHERE u.id=person
$$;
