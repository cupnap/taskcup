CREATE TABLE project_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX project_categories_by_name ON project_categories (lower(name));

ALTER TABLE projects
  ADD COLUMN type text NOT NULL DEFAULT 'software' CHECK (type IN ('software','business')),
  ADD COLUMN management text NOT NULL DEFAULT 'company' CHECK (management IN ('company','team')),
  ADD COLUMN access_mode text NOT NULL DEFAULT 'private' CHECK (access_mode IN ('private','limited','open')),
  ADD COLUMN url text,
  ADD COLUMN avatar text,
  ADD COLUMN category_id uuid REFERENCES project_categories(id) ON DELETE SET NULL,
  ADD COLUMN features jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN trashed_at timestamptz,
  ADD CHECK (management='team' OR access_mode='private');
CREATE INDEX projects_by_category ON projects(category_id,id) WHERE category_id IS NOT NULL;
CREATE INDEX projects_trash_expiry ON projects(trashed_at,id) WHERE trashed_at IS NOT NULL;

-- A project key has a single owner for as long as the project exists, including
-- while it is in the trash. Aliases point to the project identity, not each issue.
CREATE TABLE project_keys (
  key text PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);
CREATE INDEX project_keys_by_project ON project_keys(project_id);
INSERT INTO project_keys SELECT key,id FROM projects;

CREATE FUNCTION reserve_project_key() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO project_keys(key,project_id) VALUES (NEW.key,NEW.id)
    ON CONFLICT(key) DO UPDATE SET project_id=excluded.project_id
    WHERE project_keys.project_id=excluded.project_id;
  IF NOT FOUND THEN
    RAISE unique_violation USING CONSTRAINT='project_keys_pkey';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER projects_reserve_key AFTER INSERT OR UPDATE OF key ON projects
  FOR EACH ROW EXECUTE FUNCTION reserve_project_key();

ALTER FUNCTION permission_subjects(uuid,uuid,boolean) RENAME TO base_project_permission_subjects;
CREATE FUNCTION permission_subjects(person uuid, project uuid, system_admin boolean) RETURNS text[]
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p.trashed_at IS NOT NULL THEN '{}'::text[] ELSE base.tokens ||
    CASE WHEN p.management='team' AND p.access_mode<>'private'
      AND 'authenticated'=ANY(base.tokens)
      AND NOT EXISTS (SELECT FROM unnest(base.tokens) subject WHERE subject LIKE 'role:%')
      AND EXISTS (SELECT FROM users u WHERE u.id=person AND NOT u.service_account)
    THEN ARRAY[CASE p.access_mode WHEN 'open' THEN 'role:member' ELSE 'role:viewer' END]
    ELSE '{}'::text[] END END
    FROM (SELECT base_project_permission_subjects(person,project,system_admin) AS tokens OFFSET 0) base
    LEFT JOIN projects p ON p.id=project
$$;
