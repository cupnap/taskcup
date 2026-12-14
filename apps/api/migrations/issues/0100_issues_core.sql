CREATE TABLE issue_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL,
  position integer NOT NULL,
  subtask boolean NOT NULL DEFAULT false,
  epic boolean NOT NULL DEFAULT false,
  is_default boolean NOT NULL DEFAULT false,
  CHECK (NOT (epic AND subtask)),
  UNIQUE (project_id, id),
  UNIQUE (project_id, name)
);
CREATE UNIQUE INDEX issue_types_default ON issue_types(project_id) WHERE is_default;

CREATE TABLE issue_statuses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL,
  category text NOT NULL CHECK (category IN ('todo','in_progress','done')),
  position integer NOT NULL,
  is_default boolean NOT NULL DEFAULT false,
  UNIQUE (project_id, id),
  UNIQUE (project_id, name)
);
CREATE UNIQUE INDEX issue_statuses_default ON issue_statuses(project_id) WHERE is_default;

CREATE TABLE issue_priorities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  position integer NOT NULL UNIQUE,
  is_default boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX issue_priorities_default ON issue_priorities(is_default) WHERE is_default;
INSERT INTO issue_priorities(name,position,is_default) VALUES
  ('Наивысший',1,false), ('Высокий',2,false), ('Средний',3,true), ('Низкий',4,false), ('Наинизший',5,false);

CREATE TABLE issue_counters (
  project_id uuid PRIMARY KEY REFERENCES projects ON DELETE CASCADE,
  last_number integer NOT NULL DEFAULT 0 CHECK (last_number >= 0)
);

CREATE FUNCTION init_project_issues(project uuid) RETURNS void LANGUAGE sql AS $$
  INSERT INTO issue_types(project_id,name,position,epic,subtask,is_default) VALUES
    (project,'Эпик',1,true,false,false), (project,'История',2,false,false,false),
    (project,'Задача',3,false,false,true), (project,'Баг',4,false,false,false),
    (project,'Подзадача',5,false,true,false);
  INSERT INTO issue_statuses(project_id,name,category,position,is_default) VALUES
    (project,'К выполнению','todo',1,true), (project,'В работе','in_progress',2,false),
    (project,'Готово','done',3,false);
  INSERT INTO issue_counters(project_id) VALUES (project);
$$;
SELECT init_project_issues(id) FROM projects;
CREATE FUNCTION init_new_project_issues() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM init_project_issues(NEW.id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER init_project_issue_options AFTER INSERT ON projects
  FOR EACH ROW EXECUTE FUNCTION init_new_project_issues();

CREATE TABLE issues (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  number integer NOT NULL CHECK (number > 0),
  type_id uuid NOT NULL,
  status_id uuid NOT NULL,
  priority_id uuid NOT NULL REFERENCES issue_priorities,
  title varchar(255) NOT NULL CHECK (length(btrim(title)) > 0),
  description text NOT NULL DEFAULT '',
  description_version integer NOT NULL DEFAULT 1,
  author_id uuid NOT NULL REFERENCES users,
  assignee_id uuid REFERENCES users,
  labels text[] NOT NULL DEFAULT '{}',
  due_date date,
  parent_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  deleted_at timestamptz,
  FOREIGN KEY (project_id,type_id) REFERENCES issue_types(project_id,id),
  FOREIGN KEY (project_id,status_id) REFERENCES issue_statuses(project_id,id),
  FOREIGN KEY (project_id,parent_id) REFERENCES issues(project_id,id),
  UNIQUE (project_id,id),
  UNIQUE (project_id,number),
  CHECK (parent_id IS DISTINCT FROM id)
);
CREATE INDEX issues_project_page ON issues(project_id,number DESC,id DESC) WHERE deleted_at IS NULL;
CREATE INDEX issues_by_parent ON issues(parent_id) WHERE deleted_at IS NULL;
CREATE INDEX issues_by_status ON issues(project_id,status_id,number DESC) WHERE deleted_at IS NULL;
CREATE INDEX issues_by_assignee ON issues(project_id,assignee_id,number DESC) WHERE deleted_at IS NULL;
CREATE INDEX issues_by_type ON issues(project_id,type_id,number DESC) WHERE deleted_at IS NULL;
CREATE INDEX issues_by_priority ON issues(project_id,priority_id,number DESC) WHERE deleted_at IS NULL;
CREATE INDEX issues_by_labels ON issues USING gin(labels) WHERE deleted_at IS NULL;

CREATE TABLE issue_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  actor_id uuid NOT NULL REFERENCES users,
  field text NOT NULL,
  old_value jsonb NOT NULL,
  new_value jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX issue_history_page ON issue_history(issue_id,created_at DESC,id DESC);

CREATE TABLE issue_watchers (
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
  PRIMARY KEY (issue_id,user_id)
);
