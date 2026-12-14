-- Rebuild the projection online through the existing resumable backfill.
-- The old buckets have no priority or label intersections to migrate.
DROP TRIGGER board_count_update ON issues;
DROP FUNCTION board_track_issue_count_update();
DROP FUNCTION board_apply_issue_count_deltas(board_issue_count_delta[]);
DROP FUNCTION board_issue_count_change(issues,bigint);
DROP TYPE board_issue_count_delta;
DROP TABLE board_issue_counts;
TRUNCATE board_issue_count_initialized;

-- Each bucket is a subtotal for a priority and zero, one or two labels,
-- optionally restricted to an assignee, author, or author assigned to
-- their own issue. Intersections let the reader count unions exactly.
CREATE TABLE board_issue_counts (
  project_id uuid NOT NULL,
  person_kind smallint NOT NULL,
  person_id uuid,
  label text,
  second_label text,
  priority_id uuid NOT NULL,
  slot integer NOT NULL,
  status_id uuid NOT NULL,
  type_id uuid NOT NULL,
  security_level_id uuid,
  board_sprint_id uuid,
  issue_count bigint NOT NULL,
  points numeric NOT NULL,
  UNIQUE NULLS NOT DISTINCT
    (project_id,person_kind,person_id,label,second_label,board_sprint_id,slot,status_id,type_id,priority_id,security_level_id)
) WITH (fillfactor=75);
CREATE TYPE board_issue_count_delta AS (
  project_id uuid,
  status_id uuid,
  type_id uuid,
  assignee_id uuid,
  author_id uuid,
  security_level_id uuid,
  board_sprint_id uuid,
  priority_id uuid,
  labels text[],
  issue_count bigint,
  points numeric
);

CREATE FUNCTION board_issue_count_change(i issues, weight bigint) RETURNS board_issue_count_delta
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT ROW(i.project_id,i.status_id,i.type_id,i.assignee_id,i.author_id,i.security_level_id,i.board_sprint_id,
    i.priority_id,i.labels,weight,coalesce(i.story_points::numeric,0)*weight)::board_issue_count_delta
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

    WITH facts AS (
      SELECT d.project_id,d.assignee_id,d.author_id,d.labels,d.status_id,d.type_id,d.priority_id,
        d.security_level_id,d.board_sprint_id,sum(d.issue_count) AS issue_count,sum(d.points) AS points
      FROM unnest(deltas) d WHERE d.project_id=project
      GROUP BY d.project_id,d.assignee_id,d.author_id,d.labels,d.status_id,d.type_id,d.priority_id,
        d.security_level_id,d.board_sprint_id
      HAVING sum(d.issue_count)<>0 OR sum(d.points)<>0
    ), entries AS (
      SELECT d.project_id,p.person_kind,p.person_id,l.label,l.second_label,d.status_id,d.type_id,d.priority_id,
        d.security_level_id,d.board_sprint_id,sum(d.issue_count) AS issue_count,sum(d.points) AS points
      FROM facts d
      CROSS JOIN LATERAL (
        VALUES (0,NULL::uuid),(1,d.assignee_id),(2,d.author_id),
          (3,CASE WHEN d.author_id=d.assignee_id THEN d.author_id END)
      ) p(person_kind,person_id)
      CROSS JOIN LATERAL (
        WITH tags AS MATERIALIZED (SELECT DISTINCT tag COLLATE "C" AS tag FROM unnest(d.labels) tag WHERE tag IS NOT NULL)
        SELECT NULL::text AS label,NULL::text AS second_label
        UNION ALL SELECT tag,NULL FROM tags
        UNION ALL SELECT a.tag,b.tag FROM tags a JOIN tags b ON a.tag<b.tag
      ) l
      WHERE p.person_kind<>3 OR p.person_id IS NOT NULL
      GROUP BY d.project_id,p.person_kind,p.person_id,l.label,l.second_label,d.status_id,d.type_id,d.priority_id,d.security_level_id,d.board_sprint_id
      HAVING sum(d.issue_count)<>0 OR sum(d.points)<>0
    ), applied AS (
      INSERT INTO board_issue_counts AS bucket
        (project_id,person_kind,person_id,label,second_label,slot,status_id,type_id,priority_id,security_level_id,board_sprint_id,issue_count,points)
      SELECT project_id,person_kind,person_id,label,second_label,slot_number,status_id,type_id,priority_id,security_level_id,board_sprint_id,issue_count,points
      FROM entries
      ON CONFLICT (project_id,person_kind,person_id,label,second_label,slot,status_id,type_id,priority_id,security_level_id,board_sprint_id)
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

CREATE OR REPLACE FUNCTION board_track_issue_count_batches() RETURNS trigger LANGUAGE plpgsql AS $$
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

-- Only changed counter facts enter the session-local table. An UPDATE that
-- changes no projected field never materializes a transition table of issues.
CREATE FUNCTION board_stage_issue_count_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_regclass('pg_temp.board_count_changes') IS NULL THEN
    CREATE TEMP TABLE board_count_changes (
      depth integer NOT NULL,
      issue_id uuid NOT NULL,
      previous board_issue_count_delta,
      current board_issue_count_delta
    );
  END IF;
  INSERT INTO pg_temp.board_count_changes VALUES (
    pg_trigger_depth(),NEW.id,
    CASE WHEN OLD.deleted_at IS NULL AND OLD.archived_at IS NULL THEN board_issue_count_change(OLD,-1) END,
    CASE WHEN NEW.deleted_at IS NULL AND NEW.archived_at IS NULL THEN board_issue_count_change(NEW,1) END
  );
  RETURN NULL;
END
$$;

CREATE FUNCTION board_track_issue_count_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas board_issue_count_delta[];
BEGIN
  IF to_regclass('pg_temp.board_count_changes') IS NULL THEN RETURN NULL; END IF;
  WITH changed AS (
    DELETE FROM pg_temp.board_count_changes WHERE depth=pg_trigger_depth()
    RETURNING issue_id,previous,current
  ), initialized AS (
    INSERT INTO board_issue_count_initialized
    SELECT issue_id FROM changed c WHERE NOT EXISTS (SELECT FROM board_issue_count_initialized r WHERE r.issue_id=c.issue_id)
    ORDER BY issue_id ON CONFLICT DO NOTHING RETURNING issue_id
  ), changes AS (
    SELECT c.previous AS delta FROM changed c WHERE c.previous IS DISTINCT FROM NULL
      AND NOT EXISTS (SELECT FROM initialized r WHERE r.issue_id=c.issue_id)
    UNION ALL SELECT c.current FROM changed c WHERE c.current IS DISTINCT FROM NULL
  )
  SELECT array_agg(delta) INTO deltas FROM changes;
  PERFORM board_apply_issue_count_deltas(deltas);
  RETURN NULL;
END
$$;

CREATE TRIGGER board_count_stage_update AFTER UPDATE ON issues
FOR EACH ROW WHEN (
  (OLD.deleted_at IS NULL AND OLD.archived_at IS NULL OR NEW.deleted_at IS NULL AND NEW.archived_at IS NULL)
  AND (OLD.project_id,OLD.status_id,OLD.type_id,OLD.assignee_id,OLD.author_id,OLD.security_level_id,OLD.board_sprint_id,
       OLD.priority_id,OLD.labels,coalesce(OLD.story_points,0),OLD.deleted_at IS NULL AND OLD.archived_at IS NULL)
    IS DISTINCT FROM
      (NEW.project_id,NEW.status_id,NEW.type_id,NEW.assignee_id,NEW.author_id,NEW.security_level_id,NEW.board_sprint_id,
       NEW.priority_id,NEW.labels,coalesce(NEW.story_points,0),NEW.deleted_at IS NULL AND NEW.archived_at IS NULL)
) EXECUTE FUNCTION board_stage_issue_count_update();

CREATE TRIGGER board_count_update AFTER UPDATE ON issues
FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_count_update();

UPDATE core_backfills SET last_id=NULL,completed_at=CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END
WHERE name='boards.overview_counts';
