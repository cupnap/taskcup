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
           -- Only subtasks inherit a sprint. Keep the parent lookup a point
           -- probe so stale statistics cannot scan the project per change.
           WHEN t.subtask THEN (
             SELECT CASE WHEN parent.project_id=i.project_id AND parent.deleted_at IS NULL
                         THEN parent.board_sprint_id END
             FROM issues parent WHERE parent.id=i.parent_id
           )
           ELSE i.board_sprint_id END AS sprint_id,
      h.id AS history_id,h.sprint_id AS old_sprint_id,coalesce(h.project_id,s.project_id) AS old_project_id,s.completed_at
    FROM (
      SELECT * FROM issues WHERE id=issue
      UNION ALL
      SELECT child.* FROM issues child JOIN issue_types child_type ON child_type.id=child.type_id AND child_type.subtask
      WHERE include_children AND child.parent_id=issue AND child.deleted_at IS NULL
    ) i
    JOIN issue_types t ON t.id=i.type_id
    JOIN issue_statuses st ON st.id=CASE WHEN i.id=issue THEN coalesce(previous_project_status,i.status_id) ELSE i.status_id END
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
