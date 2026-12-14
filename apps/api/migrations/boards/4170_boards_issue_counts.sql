CREATE TABLE board_issue_counts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid NOT NULL,
  status_id uuid NOT NULL,
  type_id uuid NOT NULL,
  priority_id uuid NOT NULL,
  -- The null author bucket combines all reporters and assignees. It is
  -- usable only for project-wide reads without a person field predicate.
  author_id uuid,
  assignee_id uuid,
  security_level_id uuid,
  board_sprint_id uuid,
  labels_hash bytea NOT NULL,
  labels text[] NOT NULL,
  shard bigint NOT NULL,
  issue_count bigint NOT NULL,
  points numeric NOT NULL,
  CHECK (author_id IS NOT NULL OR assignee_id IS NULL),
  UNIQUE NULLS NOT DISTINCT
    (project_id,status_id,type_id,priority_id,author_id,assignee_id,security_level_id,board_sprint_id,labels_hash,shard)
);
CREATE INDEX board_issue_counts_project ON board_issue_counts(project_id) WHERE author_id IS NULL;
CREATE INDEX board_issue_counts_author ON board_issue_counts(author_id,project_id) WHERE author_id IS NOT NULL;
CREATE INDEX board_issue_counts_assignee ON board_issue_counts(assignee_id,project_id) WHERE author_id IS NOT NULL;

-- A receipt marks the start of tracking for one issue. Backfill locks the
-- source row while it claims the receipt, so later edits apply both sides.
CREATE TABLE board_issue_count_initialized (issue_id uuid PRIMARY KEY);

CREATE TYPE board_issue_count_delta AS (
  issue_id uuid,
  project_id uuid,
  status_id uuid,
  type_id uuid,
  priority_id uuid,
  author_id uuid,
  assignee_id uuid,
  security_level_id uuid,
  board_sprint_id uuid,
  labels text[],
  issue_count bigint,
  points numeric
);

CREATE FUNCTION board_issue_count_change(i issues, weight bigint) RETURNS board_issue_count_delta
LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT ROW(i.id,i.project_id,i.status_id,i.type_id,i.priority_id,i.author_id,i.assignee_id,i.security_level_id,
    i.board_sprint_id,i.labels,weight,coalesce(i.story_points::numeric,0)*weight)::board_issue_count_delta
$$;

CREATE FUNCTION board_apply_issue_count_deltas(deltas board_issue_count_delta[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  empty_buckets bigint[];
BEGIN
  IF deltas IS NULL THEN RETURN; END IF;
  WITH entries AS (
    SELECT d.project_id,d.status_id,d.type_id,d.priority_id,p.author_id,p.assignee_id,d.security_level_id,
      d.board_sprint_id,d.labels,d.issue_count,d.points,sha256(convert_to(d.labels::text,'UTF8')) AS labels_hash,
      hashtextextended(d.issue_id::text,4170) & 31 AS shard
    FROM unnest(deltas) d
    CROSS JOIN LATERAL (VALUES (d.author_id,d.assignee_id),(NULL::uuid,NULL::uuid)) p(author_id,assignee_id)
  ), applied AS (
    INSERT INTO board_issue_counts AS bucket
      (project_id,status_id,type_id,priority_id,author_id,assignee_id,security_level_id,
       board_sprint_id,labels_hash,labels,shard,issue_count,points)
    SELECT project_id,status_id,type_id,priority_id,author_id,assignee_id,security_level_id,
      board_sprint_id,labels_hash,labels,shard,sum(issue_count),sum(points)
    FROM entries
    GROUP BY project_id,status_id,type_id,priority_id,author_id,assignee_id,security_level_id,board_sprint_id,labels_hash,labels,shard
    HAVING sum(issue_count)<>0 OR sum(points)<>0
    ORDER BY project_id,status_id,type_id,priority_id,author_id,assignee_id,security_level_id,board_sprint_id,labels_hash,shard
    ON CONFLICT (project_id,status_id,type_id,priority_id,author_id,assignee_id,security_level_id,board_sprint_id,labels_hash,shard)
    DO UPDATE SET issue_count=bucket.issue_count+excluded.issue_count,points=bucket.points+excluded.points
    RETURNING id,issue_count
  )
  SELECT array_agg(id) FILTER (WHERE issue_count=0) INTO empty_buckets FROM applied;

  IF empty_buckets IS NOT NULL THEN
    DELETE FROM board_issue_counts WHERE id=ANY(empty_buckets);
  END IF;
END
$$;

CREATE FUNCTION board_track_issue_counts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas board_issue_count_delta[];
BEGIN
  IF TG_OP='TRUNCATE' THEN
    TRUNCATE board_issue_counts,board_issue_count_initialized;
  ELSIF TG_OP='INSERT' THEN
    INSERT INTO board_issue_count_initialized SELECT id FROM after_issues ORDER BY id;
    SELECT array_agg(board_issue_count_change(ROW(i.*)::issues,1)) INTO deltas FROM after_issues i
      WHERE i.deleted_at IS NULL AND i.archived_at IS NULL;
  ELSIF TG_OP='DELETE' THEN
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

CREATE TRIGGER board_count_insert AFTER INSERT ON issues REFERENCING NEW TABLE AS after_issues
FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_counts();
CREATE FUNCTION board_track_first_issue_count_update() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas board_issue_count_delta[] := ARRAY[]::board_issue_count_delta[];
BEGIN
  INSERT INTO board_issue_count_initialized VALUES (NEW.id) ON CONFLICT DO NOTHING;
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
CREATE TRIGGER board_count_update AFTER UPDATE ON issues
FOR EACH ROW WHEN (
  (OLD.project_id,OLD.status_id,OLD.type_id,OLD.assignee_id,OLD.author_id,OLD.security_level_id,OLD.board_sprint_id,
   OLD.priority_id,OLD.labels,coalesce(OLD.story_points,0),OLD.deleted_at IS NULL AND OLD.archived_at IS NULL)
  IS DISTINCT FROM
  (NEW.project_id,NEW.status_id,NEW.type_id,NEW.assignee_id,NEW.author_id,NEW.security_level_id,NEW.board_sprint_id,
   NEW.priority_id,NEW.labels,coalesce(NEW.story_points,0),NEW.deleted_at IS NULL AND NEW.archived_at IS NULL)
) EXECUTE FUNCTION board_track_first_issue_count_update();
CREATE TRIGGER board_count_delete AFTER DELETE ON issues REFERENCING OLD TABLE AS before_issues
FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_counts();
CREATE TRIGGER board_count_truncate AFTER TRUNCATE ON issues FOR EACH STATEMENT EXECUTE FUNCTION board_track_issue_counts();

INSERT INTO core_backfills(name,completed_at) SELECT 'boards.issue_counts',
  CASE WHEN EXISTS (SELECT FROM issues) THEN NULL ELSE now() END;
