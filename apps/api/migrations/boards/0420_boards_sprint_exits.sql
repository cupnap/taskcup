DROP TRIGGER record_board_sprint_membership ON issues;

ALTER TABLE board_sprint_history
  ADD COLUMN exit_outcome text CHECK (exit_outcome IN ('done_at_completion','carried_over','removed','deleted','moved_project')),
  ADD COLUMN done_at_exit boolean;

-- The old completion transaction wrote history before it wrote completed_at.
-- Use the shared row transaction, rather than a time window that could include earlier deletions.
WITH legacy_exits AS (
  SELECT h.id, s.completed_at, i.deleted_at IS NOT NULL AND i.deleted_at <= h.left_at AS deleted,
    s.status='completed' AND h.xmin=s.xmin AND h.xmin::text::bigint>2 AS completed_together,
    coalesce(old_status.category, issue_status.category)='done' AS done
  FROM board_sprint_history h
  JOIN board_sprints s ON s.id=h.sprint_id
  JOIN issues i ON i.id=h.issue_id
  JOIN issue_statuses issue_status ON issue_status.id=i.status_id
  LEFT JOIN LATERAL (
    SELECT ch.old_value #>> '{}' AS status_id FROM issue_history ch
    WHERE ch.issue_id=i.id AND ch.field='statusId' AND ch.created_at>h.left_at
    ORDER BY ch.created_at,ch.id LIMIT 1
  ) change ON true
  LEFT JOIN issue_statuses old_status ON old_status.id::text=change.status_id
  WHERE h.left_at IS NOT NULL
)
UPDATE board_sprint_history h SET
  left_at=CASE WHEN NOT e.deleted AND e.completed_together THEN e.completed_at ELSE h.left_at END,
  exit_outcome=CASE WHEN e.deleted THEN 'deleted'
    WHEN e.completed_together THEN CASE WHEN e.done THEN 'done_at_completion' ELSE 'carried_over' END
    ELSE 'removed' END,
  done_at_exit=e.done
FROM legacy_exits e WHERE e.id=h.id;

ALTER TABLE board_sprint_history ADD CONSTRAINT board_sprint_history_exit_snapshot CHECK (
  (left_at IS NULL) = (exit_outcome IS NULL) AND (left_at IS NULL) = (done_at_exit IS NULL)
);

CREATE FUNCTION normalize_board_sprint_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.board_sprint_id IS NOT NULL AND EXISTS (
    SELECT 1 FROM issue_types WHERE id=NEW.type_id AND (epic OR subtask)
  ) THEN
    NEW.board_sprint_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER normalize_board_sprint_membership BEFORE INSERT OR UPDATE OF board_sprint_id,type_id ON issues
  FOR EACH ROW EXECUTE FUNCTION normalize_board_sprint_membership();

CREATE FUNCTION sync_board_sprint_history(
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
      h.id AS history_id,h.sprint_id AS old_sprint_id,s.project_id AS old_project_id,s.completed_at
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
      INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,start_points)
      SELECT id,member.id,exit_at,CASE WHEN status='active' THEN member.story_points END
      FROM board_sprints WHERE id=member.sprint_id;
    END IF;
  END LOOP;
END;
$$;

-- Keep valid history and reconcile open intervals with the parent's actual sprint.
UPDATE issues i SET board_sprint_id=NULL FROM issue_types t
WHERE t.id=i.type_id AND (t.epic OR t.subtask) AND i.board_sprint_id IS NOT NULL;
SELECT sync_board_sprint_history(i.id,false,NULL,statement_timestamp())
FROM issues i JOIN issue_types t ON t.id=i.type_id
WHERE (t.subtask OR t.epic) AND (
  EXISTS (SELECT 1 FROM board_sprint_history h WHERE h.issue_id=i.id AND h.left_at IS NULL)
  OR (i.deleted_at IS NULL AND EXISTS (
    SELECT 1 FROM issues p WHERE p.id=i.parent_id AND p.board_sprint_id IS NOT NULL
  ))
);

CREATE OR REPLACE FUNCTION record_board_sprint_membership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NEW.board_sprint_id IS NOT NULL OR NEW.parent_id IS NOT NULL THEN
      PERFORM sync_board_sprint_history(NEW.id,false,NULL,clock_timestamp());
    END IF;
  ELSIF (OLD.board_sprint_id,OLD.project_id,OLD.parent_id,OLD.type_id,OLD.deleted_at)
        IS DISTINCT FROM (NEW.board_sprint_id,NEW.project_id,NEW.parent_id,NEW.type_id,NEW.deleted_at) THEN
    PERFORM sync_board_sprint_history(
      NEW.id,OLD.board_sprint_id IS DISTINCT FROM NEW.board_sprint_id,
      CASE WHEN OLD.project_id<>NEW.project_id THEN OLD.status_id END,clock_timestamp()
    );
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER record_board_sprint_membership
  AFTER INSERT OR UPDATE OF board_sprint_id,project_id,parent_id,type_id,deleted_at ON issues
  FOR EACH ROW EXECUTE FUNCTION record_board_sprint_membership();
