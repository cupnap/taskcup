-- The original project is retained as the board's stable project context.
-- A null explicit location inherits that project for legacy and seeded boards.
ALTER TABLE boards
  ADD COLUMN filter_id uuid,
  ADD COLUMN location_project_id uuid REFERENCES projects ON DELETE SET NULL,
  ADD COLUMN location_user_id uuid REFERENCES users ON DELETE SET NULL,
  ADD CHECK (num_nonnulls(location_project_id,location_user_id)<=1);

-- Keep a stale reference when a saved filter is deleted, so access fails
-- closed and the board cannot silently become visible to the whole project.
CREATE INDEX boards_saved_filter ON boards(filter_id) WHERE filter_id IS NOT NULL;
CREATE INDEX boards_project_location ON boards(coalesce(location_project_id,project_id),name,id)
  WHERE location_user_id IS NULL;
CREATE INDEX boards_personal_location ON boards(location_user_id,name,id) WHERE location_user_id IS NOT NULL;

CREATE TABLE board_administrators (
  board_id uuid NOT NULL REFERENCES boards ON DELETE CASCADE,
  user_id uuid REFERENCES users ON DELETE CASCADE,
  group_id uuid REFERENCES permission_groups ON DELETE CASCADE,
  CHECK (num_nonnulls(user_id,group_id)=1),
  UNIQUE (board_id,user_id),
  UNIQUE (board_id,group_id)
);

ALTER TABLE board_column_statuses
  DROP CONSTRAINT board_column_statuses_project_id_board_id_fkey;

CREATE TABLE board_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  parallel_sprints boolean NOT NULL DEFAULT false
);
INSERT INTO board_settings DEFAULT VALUES;

DROP INDEX board_sprints_one_active;
CREATE INDEX board_sprints_active ON board_sprints(board_id,id) WHERE status='active';
ALTER TABLE board_sprints
  DROP CONSTRAINT board_sprints_project_id_board_id_fkey,
  ALTER COLUMN board_id DROP NOT NULL,
  ADD FOREIGN KEY (board_id) REFERENCES boards ON DELETE SET NULL;
ALTER TABLE board_sprint_history ADD COLUMN project_id uuid;

INSERT INTO core_backfills(name,completed_at)
SELECT 'boards.sprint_history_project',CASE WHEN EXISTS (SELECT FROM board_sprint_history) THEN NULL ELSE now() END;

CREATE OR REPLACE FUNCTION sync_board_sprint_history(
  issue uuid, include_children boolean, previous_project_status uuid, changed_at timestamptz
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  member record;
  exit_at timestamptz;
  outcome text;
BEGIN
  FOR member IN
    SELECT i.id,i.project_id,i.deleted_at,i.story_points,st.category='done' AS done,
      CASE WHEN i.deleted_at IS NOT NULL OR t.epic THEN NULL
           WHEN t.subtask THEN parent.board_sprint_id ELSE i.board_sprint_id END AS sprint_id,
      h.id AS history_id,h.sprint_id AS old_sprint_id,coalesce(h.project_id,s.project_id) AS old_project_id,s.completed_at
    FROM (
      SELECT * FROM issues WHERE id=issue
      UNION ALL
      SELECT child.* FROM issues child JOIN issue_types child_type ON child_type.id=child.type_id AND child_type.subtask
      WHERE include_children AND child.parent_id=issue AND child.deleted_at IS NULL
    ) i
    JOIN issue_types t ON t.id=i.type_id
    JOIN issue_statuses st ON st.id=CASE WHEN i.id=issue THEN coalesce(previous_project_status,i.status_id) ELSE i.status_id END
    LEFT JOIN issues parent ON t.subtask AND parent.id=i.parent_id AND parent.project_id=i.project_id AND parent.deleted_at IS NULL
    LEFT JOIN board_sprint_history h ON h.issue_id=i.id AND h.left_at IS NULL
    LEFT JOIN board_sprints s ON s.id=h.sprint_id
  LOOP
    IF member.sprint_id IS NOT DISTINCT FROM member.old_sprint_id THEN CONTINUE; END IF;
    exit_at := changed_at;
    IF member.history_id IS NOT NULL THEN
      IF member.deleted_at IS NOT NULL THEN
        outcome := 'deleted';
        exit_at := member.deleted_at;
      ELSIF member.old_project_id<>member.project_id THEN
        outcome := 'moved_project';
      ELSIF member.completed_at IS NOT NULL THEN
        outcome := CASE WHEN member.done THEN 'done_at_completion' ELSE 'carried_over' END;
        exit_at := member.completed_at;
      ELSE
        outcome := 'removed';
      END IF;
      UPDATE board_sprint_history SET
        left_at=exit_at,end_points=member.story_points,exit_outcome=outcome,done_at_exit=member.done
      WHERE id=member.history_id;
    END IF;
    IF member.sprint_id IS NOT NULL THEN
      INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points,project_id)
      SELECT id,member.id,exit_at,CASE WHEN status='active' THEN member.story_points END,member.project_id
      FROM board_sprints WHERE id=member.sprint_id;
    END IF;
  END LOOP;
END;
$$;

-- Pre-composition writers and repair scripts can omit the entry project.
CREATE OR REPLACE FUNCTION mark_board_sprint_history_subtask() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT t.subtask,coalesce(NEW.project_id,i.project_id) INTO NEW.subtask,NEW.project_id
  FROM issues i JOIN issue_types t ON t.id=i.type_id WHERE i.id=NEW.issue_id;
  RETURN NEW;
END;
$$;
