DROP TRIGGER board_count_insert ON issues;
DROP TRIGGER board_count_update ON issues;
DROP TRIGGER board_count_delete ON issues;
DROP TRIGGER board_count_truncate ON issues;
DROP FUNCTION board_track_issue_counts();
DROP FUNCTION IF EXISTS board_track_first_issue_count_update();
DROP FUNCTION board_apply_issue_count_deltas(board_issue_count_delta[]);
DROP FUNCTION board_issue_count_change(issues,bigint);
DROP TYPE board_issue_count_delta;
DROP TABLE board_issue_counts, board_issue_count_initialized;
DELETE FROM core_backfills WHERE name='boards.issue_counts';

-- A row is a subtotal for one label (NULL = all labels), optionally restricted
-- to one assignee (including unassigned). Label combinations and author ×
-- assignee pairs do not define additional buckets.
CREATE TABLE board_issue_counts (
  project_id uuid NOT NULL,
  by_assignee boolean NOT NULL,
  assignee_id uuid,
  label text,
  slot integer NOT NULL,
  status_id uuid NOT NULL,
  type_id uuid NOT NULL,
  security_level_id uuid,
  board_sprint_id uuid,
  issue_count bigint NOT NULL,
  points numeric NOT NULL,
  UNIQUE NULLS NOT DISTINCT
    (project_id,by_assignee,assignee_id,label,board_sprint_id,slot,status_id,type_id,security_level_id)
) WITH (fillfactor=75);
CREATE TABLE board_issue_count_initialized (issue_id uuid PRIMARY KEY);

CREATE TYPE board_issue_count_delta AS (
  project_id uuid,
  status_id uuid,
  type_id uuid,
  assignee_id uuid,
  security_level_id uuid,
  board_sprint_id uuid,
  labels text[],
  issue_count bigint,
  points numeric
);

CREATE FUNCTION board_issue_count_change(i issues, weight bigint) RETURNS board_issue_count_delta
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT ROW(i.project_id,i.status_id,i.type_id,i.assignee_id,i.security_level_id,i.board_sprint_id,
    i.labels,weight,coalesce(i.story_points::numeric,0)*weight)::board_issue_count_delta
$$;

-- Writers may use any slot for signed deltas. A transaction that already
-- holds a slot can reuse it; another transaction tries the next slot without
-- waiting for a row touched by an unrelated issue edit.
CREATE FUNCTION board_apply_issue_count_deltas(deltas board_issue_count_delta[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  project uuid;
  slot_number integer;
  empty_buckets tid[];
BEGIN
  IF deltas IS NULL THEN RETURN; END IF;
  FOR project IN SELECT DISTINCT d.project_id FROM unnest(deltas) d ORDER BY 1 LOOP
    slot_number := 0;
    WHILE NOT pg_try_advisory_xact_lock(hashtextextended(project::text || ':' || slot_number::text,4172)) LOOP
      slot_number := slot_number+1;
    END LOOP;

    WITH entries AS (
      SELECT d.project_id,p.by_assignee,p.assignee_id,l.label,d.status_id,d.type_id,
        d.security_level_id,d.board_sprint_id,sum(d.issue_count) AS issue_count,sum(d.points) AS points
      FROM unnest(deltas) d
      CROSS JOIN LATERAL (VALUES (false,NULL::uuid),(true,d.assignee_id)) p(by_assignee,assignee_id)
      CROSS JOIN LATERAL (
        SELECT NULL::text AS label UNION ALL SELECT DISTINCT tag FROM unnest(d.labels) tag WHERE tag IS NOT NULL
      ) l
      WHERE d.project_id=project
      GROUP BY d.project_id,p.by_assignee,p.assignee_id,l.label,d.status_id,d.type_id,d.security_level_id,d.board_sprint_id
      HAVING sum(d.issue_count)<>0 OR sum(d.points)<>0
    ), applied AS (
      INSERT INTO board_issue_counts AS bucket
        (project_id,by_assignee,assignee_id,label,slot,status_id,type_id,security_level_id,board_sprint_id,issue_count,points)
      SELECT project_id,by_assignee,assignee_id,label,slot_number,status_id,type_id,security_level_id,board_sprint_id,issue_count,points
      FROM entries
      ON CONFLICT (project_id,by_assignee,assignee_id,label,slot,status_id,type_id,security_level_id,board_sprint_id)
      DO UPDATE SET issue_count=bucket.issue_count+excluded.issue_count,points=bucket.points+excluded.points
      RETURNING ctid,issue_count,points
    )
    SELECT array_agg(ctid) FILTER (WHERE issue_count=0 AND points=0) INTO empty_buckets FROM applied;

    IF empty_buckets IS NOT NULL THEN
      DELETE FROM board_issue_counts WHERE ctid=ANY(empty_buckets);
    END IF;
  END LOOP;
END
$$;

CREATE FUNCTION board_track_issue_count_batches() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas board_issue_count_delta[];
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE board_issue_counts,board_issue_count_initialized;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO board_issue_count_initialized SELECT id FROM after_issues ORDER BY id;
    SELECT array_agg(board_issue_count_change(ROW(i.*)::issues,1)) INTO deltas FROM after_issues i
      WHERE i.deleted_at IS NULL AND i.archived_at IS NULL;
  ELSE
    WITH removed AS (
      DELETE FROM board_issue_count_initialized receipt USING before_issues b WHERE receipt.issue_id=b.id
      RETURNING receipt.issue_id
    )
    SELECT array_agg(board_issue_count_change(ROW(i.*)::issues,-1)) INTO deltas
    FROM before_issues i JOIN removed r ON r.issue_id=i.id
    WHERE i.deleted_at IS NULL AND i.archived_at IS NULL;
  END IF;
  PERFORM board_apply_issue_count_deltas(deltas);
  RETURN NULL;
END
$$;

CREATE FUNCTION board_track_issue_count_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas board_issue_count_delta[] := ARRAY[]::board_issue_count_delta[];
BEGIN
  INSERT INTO board_issue_count_initialized VALUES (NEW.id) ON CONFLICT DO NOTHING;
  -- Before backfill has reached this issue, only its new state contributes.
  IF NOT FOUND AND OLD.deleted_at IS NULL AND OLD.archived_at IS NULL THEN
    deltas := array_append(deltas,board_issue_count_change(OLD,-1));
  END IF;
  IF NEW.deleted_at IS NULL AND NEW.archived_at IS NULL THEN
    deltas := array_append(deltas,board_issue_count_change(NEW,1));
  END IF;
  PERFORM board_apply_issue_count_deltas(deltas);
  RETURN NULL;
END
$$;

CREATE TRIGGER board_count_insert AFTER INSERT ON issues REFERENCING NEW TABLE AS after_issues
FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_count_batches();
CREATE TRIGGER board_count_delete AFTER DELETE ON issues REFERENCING OLD TABLE AS before_issues
FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_count_batches();
CREATE TRIGGER board_count_truncate AFTER TRUNCATE ON issues
FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_count_batches();
CREATE TRIGGER board_count_update AFTER UPDATE OF project_id,status_id,type_id,assignee_id,security_level_id,board_sprint_id,
  labels,story_points,deleted_at,archived_at ON issues
FOR EACH ROW WHEN (
  (OLD.project_id,OLD.status_id,OLD.type_id,OLD.assignee_id,OLD.security_level_id,OLD.board_sprint_id,
   OLD.labels,OLD.story_points,OLD.deleted_at IS NULL,OLD.archived_at IS NULL)
  IS DISTINCT FROM
  (NEW.project_id,NEW.status_id,NEW.type_id,NEW.assignee_id,NEW.security_level_id,NEW.board_sprint_id,
   NEW.labels,NEW.story_points,NEW.deleted_at IS NULL,NEW.archived_at IS NULL)
) EXECUTE FUNCTION board_track_issue_count_update();

INSERT INTO core_backfills(name,completed_at) SELECT 'boards.overview_counts',
  CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;
