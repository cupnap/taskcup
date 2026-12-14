CREATE TABLE release_version_progress (
  version_id uuid NOT NULL REFERENCES release_versions ON DELETE CASCADE,
  subject_id uuid,
  relation text NOT NULL,
  security_level_id uuid,
  status_id uuid NOT NULL,
  shard integer NOT NULL,
  issue_count bigint NOT NULL,
  UNIQUE NULLS NOT DISTINCT (version_id,subject_id,relation,security_level_id,status_id,shard)
);

CREATE TYPE release_progress_delta AS (
  version_id uuid, status_id uuid, security_level_id uuid,
  author_id uuid, assignee_id uuid, issue_count bigint
);

CREATE FUNCTION apply_release_progress(deltas release_progress_delta[], shard integer)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO release_version_progress AS p(version_id,subject_id,relation,security_level_id,status_id,shard,issue_count)
  SELECT d.version_id,a.subject_id,a.relation,d.security_level_id,d.status_id,shard,sum(d.issue_count)
  FROM unnest(deltas) d CROSS JOIN LATERAL (VALUES
    (NULL::uuid,'project'),
    (d.author_id,CASE WHEN d.author_id=d.assignee_id THEN 'both' ELSE 'author' END),
    (CASE WHEN d.assignee_id<>d.author_id THEN d.assignee_id END,'assignee')
  ) a(subject_id,relation)
  WHERE a.subject_id IS NOT NULL OR a.relation='project'
  GROUP BY d.version_id,a.subject_id,a.relation,d.security_level_id,d.status_id
  HAVING sum(d.issue_count)<>0
  ORDER BY d.version_id,a.subject_id,a.relation,d.security_level_id,d.status_id
  ON CONFLICT (version_id,subject_id,relation,security_level_id,status_id,shard)
  DO UPDATE SET issue_count=p.issue_count+excluded.issue_count
$$;

-- Signed deltas let unrelated writers update different shards of the same
-- version, even when a batch assigns hundreds of issues to one status.
CREATE FUNCTION release_progress_shard()
RETURNS integer LANGUAGE sql AS $$
  SELECT (pg_current_xact_id()::text::bigint % 64)::integer
$$;

SELECT apply_release_progress(array_agg(ROW(
    version_id,status_id,security_level_id,author_id,assignee_id,issue_count
  )::release_progress_delta), 0)
FROM (
  SELECT m.version_id,i.status_id,i.security_level_id,i.author_id,i.assignee_id,count(*) AS issue_count
  FROM release_issue_versions m JOIN issues i ON i.id=m.issue_id
  WHERE m.field='fixVersions' AND i.deleted_at IS NULL
  GROUP BY m.version_id,i.status_id,i.security_level_id,i.author_id,i.assignee_id
) tally;

CREATE FUNCTION refresh_release_progress_links()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas release_progress_delta[];
BEGIN
  SELECT array_agg(ROW(version_id,status_id,security_level_id,author_id,assignee_id,issue_count)::release_progress_delta)
  INTO deltas
  FROM (
    SELECT m.version_id,i.status_id,i.security_level_id,i.author_id,i.assignee_id,
      count(*) * TG_ARGV[0]::integer AS issue_count
    FROM changed_links m JOIN issues i ON i.id=m.issue_id
    JOIN release_versions v ON v.id=m.version_id
    WHERE m.field='fixVersions' AND i.deleted_at IS NULL
    GROUP BY m.version_id,i.status_id,i.security_level_id,i.author_id,i.assignee_id
  ) tally;
  IF deltas IS NOT NULL THEN
    PERFORM apply_release_progress(deltas,release_progress_shard());
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER release_progress_fix_added
AFTER INSERT ON release_issue_versions REFERENCING NEW TABLE AS changed_links
FOR EACH STATEMENT EXECUTE FUNCTION refresh_release_progress_links('1');

CREATE TRIGGER release_progress_fix_removed
AFTER DELETE ON release_issue_versions REFERENCING OLD TABLE AS changed_links
FOR EACH STATEMENT EXECUTE FUNCTION refresh_release_progress_links('-1');

CREATE TRIGGER release_progress_fix_updated_old
AFTER UPDATE ON release_issue_versions REFERENCING OLD TABLE AS changed_links
FOR EACH STATEMENT EXECUTE FUNCTION refresh_release_progress_links('-1');

CREATE TRIGGER release_progress_fix_updated_new
AFTER UPDATE ON release_issue_versions REFERENCING NEW TABLE AS changed_links
FOR EACH STATEMENT EXECUTE FUNCTION refresh_release_progress_links('1');

CREATE FUNCTION refresh_release_progress_issues()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas release_progress_delta[];
BEGIN
  WITH changed AS MATERIALIZED (
    SELECT b.id,b.status_id,b.security_level_id,b.author_id,b.assignee_id,b.deleted_at,
      a.status_id AS next_status,a.security_level_id AS next_level,a.author_id AS next_author,
      a.assignee_id AS next_assignee,a.deleted_at AS next_deleted
    FROM before_issues b JOIN after_issues a USING(id)
    WHERE (b.status_id,b.author_id,b.assignee_id,b.security_level_id,b.deleted_at)
      IS DISTINCT FROM (a.status_id,a.author_id,a.assignee_id,a.security_level_id,a.deleted_at)
  ), sides AS (
    SELECT c.id,s.status_id,s.security_level_id,s.author_id,s.assignee_id,s.delta
    FROM changed c CROSS JOIN LATERAL (VALUES
      (c.status_id,c.security_level_id,c.author_id,c.assignee_id,c.deleted_at,-1),
      (c.next_status,c.next_level,c.next_author,c.next_assignee,c.next_deleted,1)
    ) s(status_id,security_level_id,author_id,assignee_id,deleted_at,delta)
    WHERE s.deleted_at IS NULL
  )
  SELECT array_agg(ROW(version_id,status_id,security_level_id,author_id,assignee_id,issue_count)::release_progress_delta)
  INTO deltas
  FROM (
    SELECT m.version_id,s.status_id,s.security_level_id,s.author_id,s.assignee_id,sum(s.delta) AS issue_count
    FROM sides s JOIN release_issue_versions m ON m.issue_id=s.id AND m.field='fixVersions'
    GROUP BY m.version_id,s.status_id,s.security_level_id,s.author_id,s.assignee_id
  ) tally;
  IF deltas IS NOT NULL THEN
    PERFORM apply_release_progress(deltas,release_progress_shard());
  END IF;
  RETURN NULL;
END
$$;

CREATE TRIGGER release_progress_issue_changed
AFTER UPDATE ON issues REFERENCING OLD TABLE AS before_issues NEW TABLE AS after_issues
FOR EACH STATEMENT EXECUTE FUNCTION refresh_release_progress_issues();

-- A cascaded membership deletion runs after the issue is gone. Remove its
-- contribution before that cascade, while the memberships can still be read.
CREATE FUNCTION remove_release_progress_issue()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  deltas release_progress_delta[];
BEGIN
  SELECT array_agg(ROW(m.version_id,OLD.status_id,OLD.security_level_id,OLD.author_id,OLD.assignee_id,-1)::release_progress_delta)
  INTO deltas
  FROM release_issue_versions m JOIN release_versions v ON v.id=m.version_id
  WHERE m.issue_id=OLD.id AND m.field='fixVersions';
  IF deltas IS NOT NULL THEN
    PERFORM apply_release_progress(deltas,release_progress_shard());
  END IF;
  RETURN OLD;
END
$$;

CREATE TRIGGER release_progress_issue_removed
BEFORE DELETE ON issues FOR EACH ROW WHEN (OLD.deleted_at IS NULL)
EXECUTE FUNCTION remove_release_progress_issue();
