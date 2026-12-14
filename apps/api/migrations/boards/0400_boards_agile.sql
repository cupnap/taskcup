CREATE TABLE boards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES projects ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  kind text NOT NULL CHECK (kind IN ('scrum','kanban')),
  swimlanes text NOT NULL DEFAULT 'none' CHECK (swimlanes IN ('none','assignee','epic')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  UNIQUE (project_id,id),
  UNIQUE (project_id,name)
);

CREATE TABLE board_columns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  board_id uuid NOT NULL REFERENCES boards ON DELETE CASCADE,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  position integer NOT NULL CHECK (position >= 0),
  wip_limit integer CHECK (wip_limit >= 0),
  backlog boolean NOT NULL DEFAULT false,
  UNIQUE (board_id,id),
  UNIQUE (board_id,position)
);
CREATE UNIQUE INDEX board_columns_one_backlog ON board_columns(board_id) WHERE backlog;

CREATE TABLE board_column_statuses (
  project_id uuid NOT NULL,
  board_id uuid NOT NULL,
  column_id uuid NOT NULL,
  status_id uuid NOT NULL,
  PRIMARY KEY (board_id,status_id),
  FOREIGN KEY (project_id,board_id) REFERENCES boards(project_id,id) ON DELETE CASCADE,
  FOREIGN KEY (board_id,column_id) REFERENCES board_columns(board_id,id) ON DELETE CASCADE,
  FOREIGN KEY (project_id,status_id) REFERENCES issue_statuses(project_id,id) ON DELETE CASCADE
);
CREATE INDEX board_column_statuses_status ON board_column_statuses(project_id,status_id);
CREATE INDEX board_column_statuses_column ON board_column_statuses(board_id,column_id);

CREATE TABLE board_sprints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL,
  board_id uuid NOT NULL,
  name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  goal text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','active','completed')),
  start_date date,
  end_date date,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (project_id,board_id) REFERENCES boards(project_id,id) ON DELETE CASCADE,
  UNIQUE (project_id,id),
  CHECK (end_date >= start_date),
  CHECK ((status='planned')=(started_at IS NULL)),
  CHECK ((status='completed')=(completed_at IS NOT NULL))
);
CREATE UNIQUE INDEX board_sprints_one_active ON board_sprints(board_id) WHERE status='active';
CREATE INDEX board_sprints_page ON board_sprints(board_id,created_at,id);

ALTER TABLE issues
  ADD COLUMN board_rank_override varchar(24) COLLATE "C"
    CHECK (board_rank_override ~ '^[0-9a-f]{23}[13579bdf]$'),
  ADD COLUMN board_rank varchar(24) COLLATE "C" GENERATED ALWAYS AS (
    CASE WHEN deleted_at IS NULL THEN
      coalesce(board_rank_override, lpad(to_hex(number),8,'0') || '0000000000000000')
    END
  ) STORED,
  ADD CONSTRAINT issues_board_rank_unique UNIQUE (project_id,board_rank) DEFERRABLE INITIALLY IMMEDIATE,
  ADD COLUMN story_points double precision CHECK (story_points >= 0 AND story_points < 'Infinity'::double precision),
  ADD COLUMN board_sprint_id uuid,
  ADD FOREIGN KEY (project_id,board_sprint_id) REFERENCES board_sprints(project_id,id) ON DELETE SET NULL (board_sprint_id);
CREATE INDEX issues_by_board_sprint ON issues(project_id,board_sprint_id,board_rank) WHERE deleted_at IS NULL;

CREATE TABLE board_sprint_history (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sprint_id uuid NOT NULL REFERENCES board_sprints ON DELETE CASCADE,
  issue_id uuid NOT NULL REFERENCES issues ON DELETE CASCADE,
  entered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  left_at timestamptz,
  start_points double precision,
  end_points double precision,
  CHECK (left_at >= entered_at)
);
CREATE UNIQUE INDEX board_sprint_history_open ON board_sprint_history(issue_id) WHERE left_at IS NULL;
CREATE INDEX board_sprint_history_issue ON board_sprint_history(issue_id,entered_at,id);
CREATE INDEX board_sprint_history_sprint ON board_sprint_history(sprint_id,entered_at,id);

CREATE FUNCTION init_project_board(project uuid) RETURNS void LANGUAGE sql AS $$
  WITH board AS (
    INSERT INTO boards(project_id,name,kind) VALUES (project,'Основная доска','scrum') RETURNING id
  ), categories AS (
    SELECT category, CASE category WHEN 'todo' THEN 0 WHEN 'in_progress' THEN 1 ELSE 2 END AS position,
      CASE category WHEN 'todo' THEN 'К выполнению' WHEN 'in_progress' THEN 'В работе' ELSE 'Готово' END AS name
    FROM issue_statuses WHERE project_id=project GROUP BY category
  ), columns AS (
    INSERT INTO board_columns(board_id,name,position)
    SELECT b.id,c.name,c.position FROM board b CROSS JOIN categories c RETURNING id,board_id,position
  )
  INSERT INTO board_column_statuses(project_id,board_id,column_id,status_id)
  SELECT project,c.board_id,c.id,s.id FROM columns c JOIN categories g ON g.position=c.position
  JOIN issue_statuses s ON s.project_id=project AND s.category=g.category;
$$;
SELECT init_project_board(id) FROM projects;

CREATE FUNCTION init_new_project_board() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM init_project_board(NEW.id);
  RETURN NEW;
END;
$$;
-- Project status initialization runs first.
CREATE TRIGGER init_project_kanban_scrum AFTER INSERT ON projects
  FOR EACH ROW EXECUTE FUNCTION init_new_project_board();
